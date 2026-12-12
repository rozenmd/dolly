import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { exceptionDetails } from "./diagnostics";
import type { Env } from "./env";
import { parsePublicId } from "./session-id";

/**
 * Dolly's issue tracker, stored in objects of its own.
 *
 * `owner` (the `Agent` class) is the control plane for sessions and it is already the busiest
 * object in the system, so nothing about projects, issues or epics lives there. The tracker is one
 * directory object named `projects` plus one object per project named `project-<CODE>`:
 *
 * - `projects` is the directory: which projects exist, who joined one, the requests that already
 *   have an answer, and a cache of each project's issue counts for the list's badge. That cache is
 *   the only derived thing stored, and it is never the authority: the project object keeps the
 *   issues, reports its counts after every issue write, and a list repairs a row it has not heard
 *   from by asking the project itself.
 * - `project-<CODE>` holds that project's issues, epics, comments, linked pull requests, its
 *   number sequence and its own request log. An epic's status is derived from its issues at every
 *   read and stored nowhere; linking a pull request stores only the `owner/repository` and number a
 *   caller names, with no GitHub call. A code is 3 to 6 letters A-Z and is also the object's name
 *   when the project is created, so the name is the identity: a code passed to a call never decides
 *   which project answers.
 *
 * Each object's name decides its role once, in the constructor. Any other name, and any method the
 * object's role does not serve, is refused before storage is touched.
 *
 * A project's CODE can be renamed, but its object's name never moves: the directory keeps the
 * current code on its `project` row and every retired code in `code_alias`, both pointing at the
 * object that holds the data (`object_name`, null meaning `project-<code>`). Numbers, comments and
 * linked pull requests hang off the object, so a rename changes the visible id (`ACME-12` becomes
 * `ZENO-12`) and nothing else; the old id resolves through the alias. A project object answers
 * under the current code its own `meta` records (`setCode`), falling back to the code its name gave
 * it, and always accepts that name's code too. The directory is the only authority on which code
 * names which object, and the sync call only changes what the object displays.
 *
 * The tracker's callers are the read/write routes (`GET/POST/PATCH /api/projects…`,
 * src/projects-routes.ts) and the sessions' `issues` tool (src/agent.ts). They answer only while
 * this directory's own switch says the tracker is on (`settings`, ON by default, only an explicit
 * false is off). The switch lives in this object's `meta` table beside the schema version, so an
 * HTTP tracker request never costs `owner` a call. A session object's `issues` tool does ask
 * `owner` for its own identity/family once per instance and for redaction secrets once per call;
 * that is the session's identity, never tracker data. The switch needs no table and no schema
 * version of its own, and an object written before it existed answers ON.
 *
 * Live updates are this directory's own, too (`fetch` and `announceProjects` below): web clients
 * hold a hibernatable WebSocket to the directory, and every successful tracker write tells it which
 * project codes moved so it can push one small event to them. Nothing about a socket is stored, no
 * read ever announces anything, and `owner` is not on that path either. A client whose tracker is
 * off gets no socket at all (the route answers the unmatched-path 404), and turning the switch off
 * closes the sockets that were open.
 *
 * Adding a Durable Object class cannot be rolled back on Cloudflare: an object's storage outlives
 * the Worker version that created it. So the class name (`Projects`), the binding (`PROJECTS`) and
 * the meaning of every table and column below are fixed for good; a later `schema_version` may only
 * ADD tables and columns, never rename or repurpose one. Version 2 added the directory's
 * `project.object_name` and `project.code_revision` columns and its `code_alias` table; version 3
 * adds the directory's four nullable status-count columns (`counts_needs_you`,
 * `counts_in_review`, `counts_done`, `counts_at`); version 4 adds the issue's nullable
 * `issue.session_id` link; version 5 adds the project object's `owner_reply` outbox (one row per
 * owner-authored issue comment, drained by `owner` to wake the project's session). `init` applies
 * them to an object created by an earlier version in the same transaction that creates any missing
 * table, so such an object is upgraded in place the first time this code touches it. Every answer is
 * plain JSON-safe data and later fields are added as optional ones, so objects and Workers running
 * different versions during a deploy still understand each other: an older Worker reading a newer
 * object records the newer version (its `describe` answer says 5) and keeps using the tables and
 * columns it knows.
 */

/**
 * The directory object's name: the one object every project is found through. It is exported
 * because a caller has to name that object to ask it anything, and this is the only definition of
 * it.
 */
export const DIRECTORY = "projects";

/** A project object's name is this prefix and its uppercase code. */
const PROJECT_PREFIX = "project-";

/** A project object's name: its uppercase code is the object's identity. */
const PROJECT_NAME = /^project-([A-Z]{3,6})$/;

/** A code as a caller may spell it; it is upper-cased before it is stored or compared. */
const CODE_INPUT = /^[A-Za-z]{3,6}$/;

/** A code as it is stored and as it names an object. */
const CODE = /^[A-Z]{3,6}$/;

/** Codes the tracker will not hand out: they read as commands, not as names. */
const RESERVED: ReadonlySet<string> = new Set(["ALL", "NEW", "API", "GEN"]);

/** The general project's code: for sessions outside any orchestrator and the chief's own items. */
const GENERAL_CODE = "GEN";

const GENERAL_TITLE = "General";

/** The schema this code creates. Version 2 added the directory's `project.object_name` and
 * `project.code_revision` columns and its `code_alias` table; version 3 adds the directory's
 * nullable status counts and the instant they were read; version 4 adds the issue's nullable
 * `session_id` link; version 5 adds the project object's `owner_reply` outbox. Older objects are
 * upgraded in place (see `init`), and nothing an earlier Worker wrote is renamed, repurposed or
 * dropped.
 */
export const SCHEMA_VERSION = 5;

const VERSION_KEY = "schema_version";

/**
 * The directory's `meta` key holding the tracker's switch: `"true"` when its routes answer. `meta`
 * is the key/value table every object already has, so the switch needs no table, no column and no
 * schema version of its own, and an object created before it existed simply has no row.
 */
const ENABLED_KEY = "enabled";

/**
 * The fixed request id internal bootstrap calls pass. The id is validated like any other write, but
 * the bootstrap itself is recorded in `meta` under {@link GENERAL_BOOTSTRAP_KEY}, never in the
 * clients' request log: a client request can never be mistaken for the bootstrap marker, and the
 * marker cannot collide with or delete a client's answer.
 */
export const GENERAL_BOOTSTRAP_REQUEST = "00000000-0000-4000-8000-000000000001";

/** The `meta` key marking that the default-on bootstrap filed GEN. */
const GENERAL_BOOTSTRAP_KEY = "general_bootstrap";

/** A project object's `meta` key holding the code it currently answers under. */
const CODE_KEY = "code";

/** A project object's `meta` key holding the newest rename revision it has applied. */
const REVISION_KEY = "code_revision";

/** The `seq` row issues and epics share, so one number names exactly one of them. */
const ITEM_SEQUENCE = "item";

/** The `request.kind` a request row was written for (idempotency; see createProject). */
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

/** An issue's description and a comment's body: long enough for a report, short enough to read. */
const BODY_MAX = 20_000;

const SESSION_MAX = 128;

/**
 * The tracker's live-update feed. A web client opens one hibernatable WebSocket to the DIRECTORY
 * object and the directory pushes one event per successful tracker write; nothing is stored for it
 * (hibernation keeps the accepted sockets itself), so a tracker read never touches it and an idle
 * client does not keep the object awake.
 */
const FEED_PATH = "/events";

/** The hibernation tag of feed sockets, apart from any other socket the object may accept. */
const FEED_TAG = "projects-feed";

/** The most live feed sockets one directory keeps; past it a new upgrade is refused (429). */
const FEED_MAX = 64;

/** The most project codes one event names; a change naming more says "refetch" instead. */
const EVENT_CODES_MAX = 8;

/** The most pull requests one issue may link; the next distinct link is refused. */
const PULL_LINKS_MAX = 20;

/**
 * The owner-reply outbox (`owner_reply`), one row per owner-authored issue comment written through
 * the tracker's HTTP routes (never the `issues` tool). Its whole purpose is a wake that is exactly
 * once per comment: the row is the tracker's own record that a delivery is genuinely pending, so a
 * forged `Agent.trackerReply` cannot turn an older comment into a new prompt.
 *
 * State machine: `pending` (due at `next_at`) → `claimed` (a delivery attempt is running; the
 * incrementing value in `claim` is its token) → `delivered` (done), `failed` (terminal and visible:
 * `reason` is `unassigned`, `missing`, `gave-up` or `paused`), or back to `pending` with a later
 * `next_at` after a transient failure. `attempts` counts transient failures only, so the backoff
 * ladder never skips a rung. A claim that is not settled within {@link OWNER_REPLY_LEASE} may be
 * claimed again (same request id, so the prompt path dedupes it), which is how a crash after the
 * claim still delivers.
 */
const OWNER_REPLY_PENDING = "pending";
const OWNER_REPLY_CLAIMED = "claimed";
const OWNER_REPLY_DELIVERED = "delivered";
const OWNER_REPLY_FAILED = "failed";

/** Why a reply will never be delivered: no session assigned, the session is gone, or it gave up. */
const OWNER_REPLY_UNASSIGNED = "unassigned";
const OWNER_REPLY_MISSING = "missing";
const OWNER_REPLY_GAVE_UP = "gave-up";
const OWNER_REPLY_PAUSED = "paused";

/** How long one delivery attempt may hold a claim before an alarm may retry it. */
const OWNER_REPLY_LEASE = 30_000;

/** A transient failure gives up this long after the row was (re)armed: 24 h, as the screens say. */
const OWNER_REPLY_GIVE_UP = 24 * 60 * 60 * 1000;

/** The backoff ladder after transient failures, then hourly: 1 s, 5 s, 30 s, 2 m, 10 m, 30 m. */
const OWNER_REPLY_BACKOFF: readonly number[] = [1_000, 5_000, 30_000, 120_000, 600_000, 1_800_000];
const OWNER_REPLY_BACKOFF_MAX = 3_600_000;

/** How many due rows one alarm drains before it re-arms itself for the rest. */
const OWNER_REPLY_PER_ALARM = 10;

/** Terminal rows are kept this long: delivered 7 days, failed 30 days (visible and re-armable). */
const OWNER_REPLY_DELIVERED_KEPT = 7 * 24 * 60 * 60 * 1000;
const OWNER_REPLY_FAILED_KEPT = 30 * 24 * 60 * 60 * 1000;

/** The most terminal rows one write prunes, so a write's cost stays bounded. */
const OWNER_REPLY_PRUNE_MAX = 100;

/** A status count is bounded so a decoded cached answer cannot hold nonsense. */
const COUNT_MAX = 1_000_000_000;

/** The most ancestors a tracker access call may name besides the acting session. */
const ISSUES_ANCESTORS_MAX = 8;

/** A page of issues or of a thread's comments: this many unless the caller asks for fewer. */
const DEFAULT_LIMIT = 20;

/** The largest page a caller can get: a bigger `limit` is clamped, never refused. */
const LIMIT_MAX = 100;

const NAME_RULE =
  "Expected the object name `projects` (the directory) or `project-<CODE>` with a code of 3 to 6 letters A-Z";

const CREATE_PROJECT_RULE =
  "Expected { code: 3 to 6 letters A-Z, title: 1 to 200 characters, description?: string, ownerSession?: a session public id, requestId: UUID }, with well-formed text";

const ENSURE_GENERAL_RULE =
  "Expected { ownerSession?: string, requestId: UUID, bootstrap?: boolean }, with well-formed text";

/** An archived GEN is never silently unarchived: the tracker says what to do instead. */
const GENERAL_ARCHIVED =
  "The general project is archived; unarchive it in Settings before turning the issue tracker on.";

/** The general project is the tracker's home and can never be archived. */
export const GENERAL_ARCHIVE_REFUSAL = "The general project cannot be archived.";

/**
 * The general project is every session's fallback home, so it cannot be given an owner: naming one
 * would make GEN resolve as that session's owned project and take it away from everyone else.
 */
export const GENERAL_OWNER_REFUSAL = "The general project cannot have an owner.";

/**
 * The author every HUMAN tracker write is attributed to: the signed-in owner of the web app, as the
 * tracker routes spell it. It is the ONE stored field that tells a person's comment from an agent's:
 * a session's `issues` tool writes its own public id here, so a comment whose `author` is this
 * constant was written by the signed-in person through the tracker's routes. The object cannot
 * verify that attribution (Durable Object RPC carries no caller identity); it only compares the
 * stored value, and a direct RPC can spell it too — see the `residual:` test. One written by any
 * session is never woken by `Agent.trackerReply`.
 */
export const TRACKER_OWNER = "owner";

/** Whether a project row is the general project, including one renamed to another code. */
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

/** The one argument `announceProjects` reads: the project codes a write moved, if it names any. */
const AnnounceProjects = Schema.Struct({ codes: Schema.optional(Schema.Array(Schema.String)) });

const Instant = Schema.Finite.check(Schema.isGreaterThan(0));

/**
 * A lone UTF-16 surrogate. JavaScript strings can hold one, but SQLite binds text as UTF-8 and
 * stores the replacement character instead, so a title holding one would come back changed from
 * storage: the answer a create returned and every later read of that project would disagree.
 * Text the tracker stores is therefore well-formed, and refused rather than silently rewritten.
 */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/** Text SQLite keeps exactly as it was bound, so an answer equals what a later read returns. */
const WellFormed = Schema.makeFilter((value: string) => !LONE_SURROGATE.test(value), {
  message: "Expected well-formed text",
});

/** Every entry point passes a clock; nothing here trusts an argument that is not a real instant. */
function instant(now: number) {
  const decoded = Schema.decodeUnknownOption(Instant)(now);

  if (Option.isNone(decoded)) throw new Error("Expected the current time");

  return decoded.value;
}

const Title = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(TITLE_MAX), WellFormed);

/** A project's description, as step 1 capped it. */
const Description = Schema.String.check(Schema.isMaxLength(PROJECT_DESCRIPTION_MAX), WellFormed);

/** An issue's description: may be empty, and is not trimmed. */
const Body = Schema.String.check(Schema.isMaxLength(BODY_MAX), WellFormed);

/** A comment's body: the same bound, and it must say something. */
export const CommentBody = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(BODY_MAX),
  WellFormed,
);

/**
 * The opaque id a write is attributed to: a session's public id, or `owner` for the person using
 * the web app. This class never authenticates it; the caller's layer does, and the tracker only
 * records what it was told.
 */
const SessionName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SESSION_MAX),
  WellFormed,
);

const Code = Schema.String.check(Schema.isPattern(CODE_INPUT));

const RequestId = Schema.String.check(Schema.isUUID());

const IssueNumber = Schema.Int.check(Schema.isGreaterThan(0));

/** A page size: one or more; a value past the maximum is clamped when it is used. */
const PageLimit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const CommentId = Schema.Int.check(Schema.isGreaterThan(0));

const IssueStatus = Schema.Literals(["needs you", "in review", "done"]);

export type IssueStatus = typeof IssueStatus.Type;

/**
 * The cursor a page names. `updatedAt` is any timestamp the write clock accepted — a fractional
 * one included — because that is what `updated_at` holds: a cursor this object answers must be one
 * this object accepts, or a caller cannot page at all.
 */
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
  /** Internal bootstrap: bypass the switch while it is turned on, and record in `meta`. */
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
  /** A session's public id, or null to clear the owner. Checked against `parsePublicId` below. */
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
  /** The `codeRevision` the directory's rename answered: a sync only ever moves forward. */
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  requestId: RequestId,
});

const CreateIssue = Schema.Struct({
  title: Title,
  description: Schema.optional(Schema.NullOr(Body)),
  status: Schema.optional(IssueStatus),
  /** The comment the issue opens with, stored in the same transaction as the issue itself. */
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
  /** The comment the epic opens with, stored in the same transaction as the epic itself. */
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

/** GitHub's pull request numbers are 32-bit; anything past that is not one. */
const PullNumber = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(2_147_483_647),
);

/** An `owner/repository` spelling: GitHub allows letters, digits, `_`, `.` and `-` in both. */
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

/** One status count as a project object may report it: non-negative and bounded. */
const StatusCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(COUNT_MAX),
);

const RecordProjectCounts = Schema.Struct({
  code: Code,
  counts: Schema.Struct({ needsYou: StatusCount, inReview: StatusCount, done: StatusCount }),
  at: Instant,
});

/** A session id the access call names: bounded text, never authenticated (see `issuesAccess`). */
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

/**
 * Which pending owner reply `Agent.trackerReply` means: the project OBJECT's name (its identity,
 * never a code), the issue number and the comment id. Identifiers only: the recipient and the text
 * are read from the tracker's own records by `owner`, never supplied by the caller.
 */
const OwnerReplyRef = Schema.Struct({
  issue: IssueNumber,
  comment: CommentId,
  /** The recipient the caller resolved for this row; a row already claimed keeps its own. */
  session: Schema.NullOr(Schema.String),
});

/** One project object's name, as a project object is addressed. */
const ProjectObject = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.makeFilter((value: string) => PROJECT_NAME.test(value), {
    message: "Expected `project-<CODE>` with a code of 3 to 6 letters A-Z",
  }),
);

const ProjectOwner = Schema.Struct({ project: ProjectObject });

/** One delivery attempt's result, reported back to the project object that owns the row. */
const SettleOwnerReply = Schema.Struct({
  comment: CommentId,
  /** The claim token `ownerReplyClaim` answered: only the current attempt may settle the row. */
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  outcome: Schema.Literals(["delivered", "none", "gone", "transient", "paused"]),
});

/** Re-arm a failed owner reply: the owner's Retry action, on one comment of one issue. */
const RetryOwnerReply = Schema.Struct({
  issue: IssueNumber,
  comment: CommentId,
  requestId: RequestId,
});

/** A body as it arrived, before any schema has had a say in it: fields a caller may omit. */
interface SentBody {
  readonly [field: string]: FieldValue;
}

/** A value an RPC body can carry for one field: what a caller can send whatever the schema says. */
type FieldValue = string | number | boolean | null | undefined | SentBody | readonly FieldValue[];

/**
 * Which of a call's fields fail their own schema: names only, never a value. A caller can send
 * anything over RPC, including nothing at all (`null`), so a missing body names every required
 * field instead of failing on the body itself.
 */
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

/**
 * One project as it is answered and stored. A stored answer is read back permissively — plain text
 * and numbers, with none of the write path's caps or patterns — because a later version may widen a
 * bound this code has today, and a legitimate retry must replay rather than fail as "an invalid
 * answer" against a rule the writer was allowed to break.
 */
const StoredProject = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  ownerSession: Schema.NullOr(Schema.String),
  /** Absent from an answer recorded before it existed: then derived from the code and object. */
  isGeneral: Schema.optional(Schema.Boolean),
  createdAt: Schema.Finite,
  archivedAt: Schema.NullOr(Schema.Finite),
  /** Absent from an answer recorded by version 1, which had no renames: it then meant `project-<code>`. */
  objectName: Schema.optional(Schema.String),
  /** Absent from an answer recorded before the directory cached counts: then unknown, not zero. */
  counts: Schema.optional(
    Schema.Struct({ needsYou: Schema.Finite, inReview: Schema.Finite, done: Schema.Finite }),
  ),
});

const StoredProjectAnswer = Schema.Struct({ project: StoredProject });

/**
 * An issue as it is answered and stored. The status is the one union the table's CHECK enforces,
 * so a stored answer cannot hold a fourth value; everything else is as permissive as a project.
 */
const StoredIssue = Schema.Struct({
  number: Schema.Finite,
  code: Schema.String,
  key: Schema.String,
  /** Absent from an answer written before epics existed, which then had no epic. */
  epicNumber: Schema.optional(Schema.NullOr(Schema.Finite)),
  /** Absent from an answer written before a spawn could name an issue. */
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

/** An issue answer recorded by any version, read as the current record (a missing epic is null). */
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
  /**
   * Additive, read-only: absent unless the tracker tried to wake a session for this comment and
   * could not. One word, the same one the outbox row's `reason` holds, so the web app renders the
   * state without a second call: `unassigned` (no session on the project), `missing` (the assigned
   * session does not exist) or `gave-up` (transient failures for 24 h). It is never stored on the
   * comment; `getIssue` adds it from the `owner_reply` outbox.
   */
  delivery: Schema.optional(Schema.Literals(["unassigned", "missing", "gave-up", "paused"])),
});

/** How one owner comment's wake ended, as the issue's HTTP view exposes it. */
export type OwnerReplyDelivery = "unassigned" | "missing" | "gave-up" | "paused";

/** A create's answer: the issue, and the first comment when the call stored one. */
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

/** An epic as it is answered and stored; its status and counts are derived when it is read. */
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

/** An epic create's answer: the epic, and the first comment when the call stored one. */
const StoredEpicAnswer = Schema.Struct({
  ...StoredEpicAnswerBase.fields,
  comment: Schema.optional(Schema.NullOr(StoredComment)),
});

const StoredEpicUpdateAnswer = Schema.Struct({
  epic: StoredEpic,
  comment: Schema.NullOr(StoredComment),
});

/** One pull request linked to an issue, as the last read of it left it. */
const StoredPull = Schema.Struct({
  repository: Schema.String,
  number: Schema.Finite,
  url: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Finite),
});

/** The links an issue has after a link or unlink call, and whether an unlink removed one. */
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
  /**
   * Whether this is the general project, by its code or after a rename. The object name is what
   * makes a renamed GEN recognisable, so a caller (the web's Manage dialog) must not have to guess
   * from the code it now shows.
   */
  readonly isGeneral: boolean;
  readonly createdAt: number;
  readonly archivedAt: number | null;
  /**
   * The object that holds this project's data: `project-<code>` until a code rename fixes it, and
   * the original code's object after that. A caller resolves a code here rather than deriving it.
   */
  readonly objectName: string;
  /**
   * The project's issue counts, as its own object last told the directory. Absent when no one has
   * told it yet (a project from before this cache existed, or one no issue write reached since):
   * a caller then shows no badge until a list repairs it, rather than inventing zeroes.
   */
  readonly counts?: ProjectStatusCounts;
};

/** The three issue statuses' counts: what a project list row shows as its badge. */
export type ProjectStatusCounts = {
  readonly needsYou: number;
  readonly inReview: number;
  readonly done: number;
};

export type ProjectCounts = ProjectStatusCounts & { readonly epics: number };

/** The tracker's switch: `true` only when the directory was told to turn its routes on. */
export type SettingsAnswer = { readonly enabled: boolean };

export type DescribeAnswer = {
  readonly code: string;
  readonly schemaVersion: number;
  /** The newest rename revision this object has applied; `resolve` answers the directory's. */
  readonly codeRevision: number;
  readonly counts: ProjectCounts;
};

export type ProjectAnswer = { readonly project: ProjectRecord };

export type ResolveAnswer = {
  readonly code: string;
  readonly objectName: string;
  /** How many times this project's code has changed: what a `setCode` sync must name. */
  readonly codeRevision: number;
  /** The project's archive moment, or null when it is live. */
  readonly archivedAt: number | null;
};

export type CodeAnswer = { readonly code: string; readonly revision: number };

export type RenameAnswer = ProjectAnswer & { readonly codeRevision: number };

export type IssueRecord = {
  readonly number: number;
  readonly code: string;
  readonly key: string;
  readonly epicNumber: number | null;
  /** The public id of the last session spawned from this issue, or null. */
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
  /** Null means no comment was stored; a legacy object can omit the field. */
  readonly comment?: CommentRecord | null;
};

export type IssueThreadAnswer = {
  readonly issue: IssueRecord;
  readonly comments: CommentRecord[];
  readonly pulls: LinkedPullRecord[];
  /** The comment id to pass as `after` for the next page, or null when this is the last one. */
  readonly nextAfter: number | null;
};

export type IssueListAnswer = {
  readonly issues: IssueRecord[];
  readonly counts: ProjectCounts;
  /** The cursor to pass as `after` for the next page, or null when this is the last one. */
  readonly nextAfter: IssueCursor | null;
};

export type IssueUpdateAnswer = {
  readonly issue: IssueRecord;
  readonly comment: CommentRecord | null;
};

export type CommentAnswer = { readonly comment: CommentRecord };

/**
 * Which session the tracker directory says owns one project object, and whether it is the general
 * project. `found: false` is a project object the directory has no row for: `owner` treats it as a
 * transient failure, never as "unassigned", because it cannot tell an outage from a missing record.
 */
export type ProjectOwnerAnswer =
  | { readonly found: false }
  | {
      readonly found: true;
      /** The session assigned through `setProjectOwner`, or null when the project has none. */
      readonly ownerSession: string | null;
      /** Whether this project object is the general project, by its own name (a rename keeps it). */
      readonly isGeneral: boolean;
      /** Whether the tracker's routes are on right now (a wake must not deliver while off). */
      readonly enabled: boolean;
      /** The project's archive moment, or null when it is live (an archived project must not wake). */
      readonly archivedAt: number | null;
    };

/**
 * One owner reply `Agent.trackerReply` may deliver, or nothing. `none` is every case that must not
 * become a prompt: no outbox row, a row that is delivered, failed or inside a live claim, a comment
 * that is not an issue's, a comment whose stored author is not {@link TRACKER_OWNER}, or an issue
 * number that does not name the comment's issue. The claim is a write: `claimed` moved the row to
 * `claimed` under the attempt token the answer carries, and only that token may settle it.
 */
export type OwnerReplyClaimAnswer =
  | { readonly state: "none" }
  | {
      readonly state: "claimed";
      /** The claim token: `ownerReplySettle` accepts only this attempt. */
      readonly attempt: number;
      /** The recipient recorded for this row (the first claim's), or null for none. */
      readonly session: string | null;
      readonly canRetarget: boolean;
      /** The project's current code, for the visible id in the message. */
      readonly code: string;
      readonly issue: {
        readonly number: number;
        readonly title: string;
        readonly status: IssueStatus;
      };
      readonly comment: CommentRecord;
    };

/** Whether a settle call matched the row's current claim (a stale attempt changes nothing). */
export type OwnerReplySettleAnswer = { readonly applied: boolean };

/** The owner's Retry action re-armed one failed row: it is pending again and an alarm is set. */
export type OwnerReplyRetryAnswer = {
  readonly commentId: number;
  readonly delivery: "pending";
};

export type EpicAnswer = {
  readonly epic: EpicRecord;
  /** Null means no comment was stored; a legacy object can omit the field. */
  readonly comment?: CommentRecord | null;
};

export type EpicUpdateAnswer = {
  readonly epic: EpicRecord;
  readonly comment: CommentRecord | null;
};

export type EpicThreadAnswer = {
  readonly epic: EpicRecord;
  readonly comments: CommentRecord[];
  /** The comment id to pass as `after` for the next page, or null when this is the last one. */
  readonly nextAfter: number | null;
};

export type EpicListAnswer = {
  readonly epics: EpicRecord[];
  /** The epic number to pass as `after` for the next page, or null when this is the last one. */
  readonly nextAfter: number | null;
};

export type LinkedPullsAnswer = {
  readonly pulls: readonly LinkedPullRecord[];
  /** Whether an unlink removed a link; a link call never carries it. */
  readonly removed?: boolean;
};

/**
 * The project a session's `issues` tool may act in, or that the tracker is off. `code` is the
 * project's current code and `objectName` the object holding it, so the caller never derives one
 * from the other.
 */
export type IssuesAccessAnswer =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly code: string; readonly objectName: string };

/** Every shape a write records as the answer its request id got. */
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

/** The role an object's name gives it, or undefined for a name the tracker does not use. */
function roleOf(name: string | undefined): Role | undefined {
  if (name === DIRECTORY) return { kind: "directory" };

  const match = name === undefined ? null : PROJECT_NAME.exec(name);

  return match ? { kind: "project", code: match[1] } : undefined;
}

/**
 * The object name a project code names — the only spelling a caller should use. The code is
 * upper-cased and checked here, so a caller cannot mint `project-acme` (which no object answers)
 * or `project-<something else>` by accident. A reserved code is still a valid name: the directory,
 * not the name, decides which codes may be handed out.
 */
export function projectObjectName(code: string): string {
  const upper = code.toUpperCase();

  if (!CODE.test(upper))
    throw new Error(`Expected a project code of 3 to 6 letters A-Z, not \`${code}\``);

  return `${PROJECT_PREFIX}${upper}`;
}

/**
 * Whether a code is one a caller may spell: 3 to 6 letters, any case (it is upper-cased before it
 * is stored or compared). The one definition of that rule, for a caller that has to answer 400
 * before it names an object.
 */
export function isProjectCode(value: string): boolean {
  return CODE_INPUT.test(value);
}

/** Whether a name is one a caller may reach as a project object (`project-<CODE>`). */
export function isProjectObjectName(value: string): boolean {
  return PROJECT_NAME.test(value);
}

/** The object name a stored (or absent) `object_name` means: a rename records it for good. */
function objectNameOf(code: string, recorded: string | null): string {
  return recorded ?? `${PROJECT_PREFIX}${code}`;
}

/** A row of the directory's `project` table, as SQLite returns it. */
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

/** The counts a stored row holds, or undefined when it holds none yet (an older row). */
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

/** A rename's recorded answer: the project it left behind, plus the revision `setCode` carries. */
function storedRenameAnswer(stored: typeof StoredRenameAnswer.Type): RenameAnswer {
  return { ...storedProjectAnswer({ project: stored.project }), codeRevision: stored.codeRevision };
}

/** A stored answer from version 1 has no `objectName`; it meant the object its code names. */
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

/**
 * The project a current code names, or the one a retired code still resolves to. The directory is
 * the only place a code becomes an object: an alias row names the object that held the data.
 */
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

/** The value a partial update keeps when it names none; `null` is a value, and clears it. */
function kept<T>(next: T | undefined, current: T): T {
  return next === undefined ? current : next;
}

function projectNotFound(code: string) {
  return new Error(`Project \`${code}\` was not found`);
}

/**
 * The one sentence a create or an update answers when an issue is put in `needs you` without the
 * comment that says what the person has to do. Both paths write the rule from here, so the wording
 * cannot drift: a model or a person reads one instruction, not two.
 */
function needsYouNeedsComment(rule: string, what = "moving an issue to `needs you`") {
  return new Error(`${rule} (failed: comment): ${what} needs a comment in the same call`);
}

/** Preflight for callers that may reach a project object from before this rule. */
export function createNeedsYouCommentError() {
  return needsYouNeedsComment(CREATE_ISSUE_RULE, "creating a `needs you` issue");
}

/**
 * The request id a create uses to finish a comment an older build dropped: a UUID derived from the
 * create's own id, so a retried create derives the same one and the comment lands once (the object
 * replays a request id it has already answered).
 */
export async function commentRequestIdFor(requestId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`create-comment:${requestId}`),
  );

  const bytes = new Uint8Array(digest).subarray(0, 16);

  // The UUID shape `Schema.isUUID()` reads: version 4 in the version nibble, RFC 4122 variant.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The one "not found" every issue method answers with. A caller that reaches a project object
 * directly gets the same refusal as one that resolved a code first, so "does this issue exist" has
 * one answer whichever call asks it.
 */
function issueNotFound(code: string, number: number) {
  return new Error(`Issue \`${code}-${number}\` was not found`);
}

function epicNotFound(code: string, number: number) {
  return new Error(`Epic \`${code}-${number}\` was not found`);
}

/** One issue row as SQLite returns it; `status` is the table's CHECK union. */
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

/** One epic row as SQLite returns it. */
type EpicRow = {
  number: number;
  title: string;
  description: string | null;
  author: string;
  author_title: string | null;
  created_at: number;
  updated_at: number;
};

/** One epic row with the issue totals its derived status and counts need. */
type EpicAggregateRow = EpicRow & {
  issues: number;
  done: number;
  needs_you: number;
  in_review: number;
};

const EPIC_COLUMNS = "number, title, description, author, author_title, created_at, updated_at";

/**
 * An epic's folded status, derived from its issues at every read and never stored: a person is
 * being asked for something when any issue says so, otherwise work in review, otherwise done once
 * at least one issue exists and all of them are done. An epic with no issues has nothing done, so
 * it needs attention like a new one.
 */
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

/** The subqueries an epic's answer folds from its issues, correlated on the epic's own number. */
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

/** The counts a project's header shows: one per status, plus how many epics it has. */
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

/**
 * The tracker's switch as the directory's `meta` table holds it: a deployment that has never chosen
 * is ON (this is the change that turns the tracker on for everyone), an explicit `"false"` is OFF,
 * and an explicit `"true"` is ON. A read never rewrites the row, so a choice survives a restart and
 * an upgrade; only `setSettings` writes it, and it stores both choices.
 */
function enabledSetting(sql: SqlStorage): boolean {
  const stored = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", ENABLED_KEY)
    .toArray()[0]?.value;

  return stored === undefined ? true : stored === "true";
}

/** The newest rename revision a project object has applied; 0 until the first sync. */
function currentRevision(sql: SqlStorage): number {
  const stored = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", REVISION_KEY)
    .toArray()[0]?.value;

  return stored !== undefined && /^[0-9]+$/.test(stored) ? Number(stored) : 0;
}

/** The code a project object answers under: the one the directory last set, else its name's. */
function currentCode(sql: SqlStorage, nameCode: string): string {
  const stored = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", CODE_KEY)
    .toArray()[0]?.value;

  const upper = stored?.toUpperCase();

  return upper !== undefined && CODE.test(upper) ? upper : nameCode;
}

/** One live-update event: the shape the web app reads on `/api/projects/events`. */
export type ProjectsEvent = {
  readonly type: "projects";
  /**
   * Orders the events one connection saw. It is this object instance's counter lifted to the clock
   * (`Math.max(last + 1, Date.now())`), so it keeps moving up across an eviction and a client may
   * compare two events it received, but it is not stored and two different objects' events are not
   * comparable.
   */
  readonly version: number;
  /** The projects whose data moved; absent means "the tracker changed, refetch what you show". */
  readonly codes?: readonly string[];
};

/**
 * The codes one event names, or undefined to mean "the tracker changed, refetch what you show".
 *
 * The event is sent to browsers, so nothing a caller passes is trusted: a list naming a value that
 * is not a distinct upper-case project code, or naming more than `EVENT_CODES_MAX` projects, names
 * no project at all rather than a partial (misleading) set. The RPC boundary decodes the list as
 * strings first (`AnnounceProjects`), so this only has to decide what may be published.
 */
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

/** The next number in the sequence issues and epics share, claimed inside the caller's transaction. */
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

/** One row of the project object's `owner_reply` outbox, as SQLite returns it. */
type OwnerReplyRow = {
  comment_id: number;
  at: number;
  /** How many transient failures this row has had; drives the backoff ladder. */
  attempts: number;
  /** How many times this row has been claimed; the CURRENT value is the claim token. */
  claim: number;
  /** The recipient the first claim resolved, or null when none was assigned then. */
  session: string | null;
  /** 1 permits the first claim after explicit Retry to replace a pinned but gone recipient. */
  rearmed: number;
  next_at: number;
  state: "pending" | "claimed" | "delivered" | "failed";
  reason: string | null;
  claimed_at: number | null;
  settled_at: number | null;
};

const OWNER_REPLY_COLUMNS =
  "comment_id, at, attempts, claim, session, rearmed, next_at, state, reason, claimed_at, settled_at";

/**
 * Record that `commentId` is a wake the project owes its session. Called ONLY inside the transaction
 * that wrote an owner-authored issue comment through `ownerReply`/`ownerUpdateIssue`; the tool's own
 * `addComment`/`updateIssue` never calls this, so a comment an agent writes has no row at all.
 */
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

/** How long after a transient failure the next attempt is due, from the claim count so far. */
function ownerReplyBackoff(attempts: number): number {
  return OWNER_REPLY_BACKOFF[attempts - 1] ?? OWNER_REPLY_BACKOFF_MAX;
}

/** One struck claim's continuation: due now (pending) or after the backoff ladder. */
function ownerReplyFailureTime(at: number, at0: number, attempts: number): number {
  return Math.min(at + ownerReplyBackoff(attempts), at0 + OWNER_REPLY_GIVE_UP);
}

/** A thread comment row with its outbox row's terminal state (a LEFT JOIN, so usually null). */
type CommentReplyRow = CommentRow & {
  reply_state: string | null;
  reply_reason: string | null;
};

/** The one-word delivery state a failed outbox row exposes, or undefined for anything else. */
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

/** One outbox row joined to the comment it belongs to: what a claim and the alarm read. */
type OwnerReplyWithComment = OwnerReplyRow & {
  author: string;
  author_title: string | null;
  item_kind: "issue" | "epic";
  item_number: number;
  body: string;
  created_at: number;
};

/** The outbox row for one comment with the comment's stored fields, or undefined. */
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

/** The alarm's due row: the outbox row plus the issue number its comment belongs to. */
type OwnerReplyDueRow = OwnerReplyRow & { item_number: number };

/** One word in `reason`: why this reply will never be delivered (S4's visible states). */
const ONLY_FAILED_RETRY = "Only a reply that was not delivered can be retried";

/** Terminal: this row will not be retried until the owner re-arms it. */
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

/**
 * Drop terminal rows past their retention: delivered after 7 days, failed after 30. A forged or
 * very late `trackerReply` for a pruned comment finds no row and therefore delivers nothing, so
 * pruning only bounds the table; it never re-opens a wake. At most {@link OWNER_REPLY_PRUNE_MAX}
 * rows go per call, so one write's work is bounded.
 */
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

/** A Retry answer as it was recorded, read back permissively like every stored answer. */
const StoredRetryAnswer = Schema.Struct({
  commentId: Schema.Finite,
  delivery: Schema.Literals(["pending"]),
});

/** A page size a caller asked for, clamped to what one page may hold. */
function pageLimit(limit: number | undefined): number {
  return Math.min(limit ?? DEFAULT_LIMIT, LIMIT_MAX);
}

/** A stored answer, read back through the schema this version understands. */
function replay<A>(schema: Schema.ConstraintDecoder<A>, result: string, requestId: string): A {
  const stored = Schema.decodeUnknownOption(schema)(JSON.parse(result));

  if (Option.isNone(stored))
    throw new Error(`The request \`${requestId}\` holds an invalid answer`);

  return stored.value;
}

export class Projects extends DurableObject<Env> {
  /** Decided once, here: an object can never change which role its name gave it. */
  private readonly role: Role | undefined;

  /** Whether this object's tables exist in this instance already. */
  private initialized = false;

  /** The schema version the database holds; version 1 objects are upgraded on first use. */
  private version = SCHEMA_VERSION;

  /**
   * The last live-update version this instance sent. Memory only: the version is lifted to the
   * clock when it is used, so an eviction cannot move it backwards and nothing needs storing.
   */
  private feedVersion = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.role = roleOf(ctx.id.name);
  }

  /**
   * The directory's tables. `project` holds one row per project, `member` who joined one through
   * what, `code_alias` the codes a renamed project left behind, and `request` the answer each
   * request id already got (see createProject).
   *
   * `project.object_name` is the object holding a project's data and is null until the first code
   * rename records it: null means `project-<code>`, which is how every project is born.
   * `project.code_revision` counts that project's renames, so a delayed `setCode` can be recognised
   * as older than the one already applied.
   *
   * `project.counts_*` are the project's issue counts as its own object last reported them, and
   * `project.counts_at` the write instant they describe: a later report replaces an earlier one,
   * and a row written before they existed has NULLs, which answer as "unknown" rather than zero.
   * They are a cache of the project object's own numbers, never an authority: the object keeps the
   * issues, and every issue write tells the directory its new counts.
   */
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

  /**
   * One project's tables. Issues and epics share ONE number sequence per project (the `item` row of
   * `seq`), so `ACME-12` names exactly one of them and a comment or a linked pull request is never
   * ambiguous about which kind it belongs to.
   *
   * `issue.status` is exactly one of the three states the tracker has, enforced by the table: a
   * fourth value is a schema change, not a value. `issue_pull` is a list of links with the last
   * state read for each, and `request` is this object's own idempotency log.
   */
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

    // Version 5: the owner-reply outbox. One row per owner-authored issue comment, never one per
    // attempt: `attempts` is a counter, so the table's growth is bounded by the comments the person
    // wrote, and terminal rows are pruned by age (see OWNER_REPLY_*). A row exists only while a wake
    // is genuinely pending, claimed, delivered or failed; nothing an agent writes creates one.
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

  /** The column names a table has, for the additive upgrade below. */
  private columnsOf(sql: SqlStorage, table: string): ReadonlySet<string> {
    return new Set(
      sql
        .exec<{ name: string }>(`PRAGMA table_info(${table})`)
        .toArray()
        .map((row) => row.name),
    );
  }

  /**
   * Bring an object created by an earlier version up to this one: additive only, in the same
   * transaction that creates any table it is missing, so a database is never left half-upgraded.
   *
   * An object created by a LATER version is left exactly as it is (this code reads only the tables
   * and columns it knows), and a second run finds everything already in place.
   */
  private upgrade(sql: SqlStorage, role: Role) {
    const stored = sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", VERSION_KEY)
      .toArray()[0]?.value;

    if (stored !== undefined && !/^[1-9][0-9]*$/.test(stored))
      throw new Error(`Invalid ${VERSION_KEY} in \`${this.ctx.id.name}\``);

    // No version row is version 1, never the current version: the first build wrote a row, so a
    // table without one predates versioning and needs every additive change. Treating it as
    // current (as this did before) left an old directory without the columns later builds read.
    const version = stored === undefined ? 1 : Number(stored);

    if (version >= SCHEMA_VERSION) return;

    // Version 2: the directory records where a renamed project's data lives, how many times it was
    // renamed, and which codes it used to answer to. Nothing version 1 wrote changes meaning.
    // Version 3: the directory caches each project's issue counts and the instant they describe.
    // An object from either earlier version gets the columns it lacks, all nullable, so every row
    // it already holds reads as "counts unknown" rather than as zeroes.
    if (role.kind === "project") {
      // Version 4: the session a spawn named from this issue. Additive and nullable, so an issue
      // written before it reads as "no session" rather than as a missing field.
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

  /**
   * Create this object's tables and record the schema version, once. It is lazy (the first call
   * does it), idempotent (every statement is `IF NOT EXISTS`, the version row is written once) and
   * one transaction, so a database is never left half-created — and an object created at an older
   * version is upgraded here, on first use, before any caller reads it.
   */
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

    // A newer version is fine: later versions only add tables and columns, and this code reads only
    // the ones it knows. A value that is not a version at all is not.
    if (stored === undefined || !/^[1-9][0-9]*$/.test(stored))
      throw new Error(`Invalid ${VERSION_KEY} in \`${this.ctx.id.name}\``);

    this.version = Number(stored);
    this.initialized = true;
  }

  /** This object's role, or the refusal every method makes for a name the tracker does not use. */
  private roleFor(method: string): Role {
    if (this.role === undefined)
      throw new Error(
        `${NAME_RULE}; \`${method}\` was called on \`${this.ctx.id.name ?? "(unnamed)"}\``,
      );

    return this.role;
  }

  /**
   * The tracker's own live-update WebSocket, on the directory object: `/api/projects/events` in the
   * Worker forwards its upgrade here after checking the switch, and this handler checks it again
   * before accepting anything, so an object reached directly cannot hand a socket to a client whose
   * tracker is off.
   *
   * A socket is hibernatable (`acceptWebSocket` with `FEED_TAG`): an idle tab does not keep this
   * object resident, and nothing about the connection is written to storage. At most `FEED_MAX`
   * are kept; past that a new upgrade is refused with a 429 rather than evicting a live one, and a
   * client retries on its own schedule.
   */
  override async fetch(request: Request): Promise<Response> {
    if (this.role?.kind !== "directory" || new URL(request.url).pathname !== FEED_PATH)
      return new Response("Not found", { status: 404 });

    this.init(this.role);

    const sql = this.ctx.storage.sql;

    if (!enabledSetting(sql)) return new Response("Not found", { status: 404 });

    // On means a readable general project, the socket included: the first event request bootstraps
    // it like the list does, and a failed write is a 503 the client retries rather than a socket
    // opened for a tracker with no home.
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

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [FEED_TAG]);

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Tell every open tracker feed that a write moved `codes` — or, with none, that the tracker
   * changed in a way no one project code names (its switch moved). The write routes call this once
   * after a successful write; a read never does.
   *
   * This is not a write: nothing is stored, the switch is re-read from this object's own `meta`
   * (off sends nothing, and closes any socket that outlived it), and there is no work here for any
   * request that is not a tracker write. A directory object from the build before this method
   * existed refuses the RPC, which the caller catches: the write it already made stays made.
   */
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

  /** One event to every open feed socket; a socket closing as we send is not a failure. */
  private sendToFeed(event: ProjectsEvent) {
    const body = JSON.stringify(event);

    for (const socket of this.ctx.getWebSockets(FEED_TAG)) {
      try {
        socket.send(body);
      } catch {
        // A socket closing as we send; hibernation drops it from the list itself.
      }
    }
  }

  /** Close every feed socket: the tracker was turned off, or this object no longer serves it. */
  private closeFeed(reason: string) {
    for (const socket of this.ctx.getWebSockets(FEED_TAG)) {
      try {
        socket.close(1000, reason);
      } catch {
        // Already closing.
      }
    }
  }

  /** The answer an earlier request with this id recorded, or a refusal that it answered another kind. */
  private priorAnswer(sql: SqlStorage, requestId: string, kind: string): string | undefined {
    const prior = sql
      .exec<{ kind: string; result: string }>(
        "SELECT kind, result FROM request WHERE request_key = ?",
        requestId,
      )
      .toArray()[0];

    // A request id answers once: the same request returns the answer the first call wrote, even
    // if the caller now spells the input differently, and a different kind of call is refused.
    if (prior === undefined) return undefined;

    if (prior.kind !== kind)
      throw new Error(`The request \`${requestId}\` already answered a \`${prior.kind}\``);

    return prior.result;
  }

  /** Record the answer this request id got, in the same transaction as the write it answered. */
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

  /** This object as the directory, its tables in place, or the refusal that it is not one. */
  private directory(method: string) {
    const role = this.roleFor(method);

    if (role.kind !== "directory")
      throw new Error(
        `\`${method}\` is a directory method: \`${this.ctx.id.name}\` is a project object`,
      );

    this.init(role);

    return { sql: this.ctx.storage.sql };
  }

  /**
   * This object as one project, its tables in place, or the refusal that it is not one. `name` is
   * the code its name gave it (its identity); `code` is the code it answers under right now, which
   * a rename moves and `setCode` records; `revision` is the newest rename applied.
   */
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

  /**
   * Tell the directory this project's issue counts, after a write that changed them, and wait for
   * the answer. The directory keeps them so a project list can show a badge without asking every
   * project object, and waiting is what makes a successful write mean the list already shows it.
   *
   * It is not part of the write's transaction — the issues are committed here before the call —
   * and a directory that cannot be told is logged, never turned into a failed write: the issues
   * are the authority and the next successful write reports again. The next list also repairs a
   * project whose counts are unknown.
   */
  private async pushProjectCounts(code: string, counts: ProjectStatusCounts, at: number) {
    try {
      await this.env.PROJECTS.getByName(DIRECTORY).recordProjectCounts({ code, counts, at });
    } catch (cause) {
      console.warn("projects_counts_failed", exceptionDetails(cause).message);
    }
  }

  /**
   * The projects the directory knows, by code. Archived projects are hidden by default — the same
   * answer version 1 gave for every project it could create, since nothing then could archive one —
   * and `includeArchived: true` lists them too.
   *
   * The directory's only list: it returns what a list shows and nothing that lives in a project's
   * object, plus `objectName`, which is where a caller finds that project's issues. It answers the
   * tracker's switch too (`enabled`), so the list route's one call both gates it and lists;
   * `settings` is the one call for a caller that only wants the switch.
   */
  async listProjects(
    value: typeof ListProjects.Type = {},
  ): Promise<{ projects: ProjectRecord[]; enabled: boolean }> {
    const { sql } = this.directory("listProjects");
    const decoded = Schema.decodeUnknownOption(ListProjects)(value);

    if (Option.isNone(decoded)) throw new Error("Expected { includeArchived?: boolean }");

    const enabled = enabledSetting(sql);

    // The general project is part of "on": a list that says on must be able to show it. A missing
    // one is created once by the internal bootstrap; an archived one is not silently unarchived —
    // the call throws and the route answers 503 instead of claiming the tracker is readable.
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

  /**
   * The tracker's switch as this directory stores it: ON when no choice was stored (the default-on
   * deploy), and otherwise exactly the stored boolean. The tracker's routes are the only readers;
   * `false` answers exactly what a path the Worker does not know answers. This method only reads:
   * the route that answers "on" ensures the general project before it does.
   *
   * It lives here and not in `owner` on purpose: `owner` is the busiest object in the system, and a
   * tracker request must not put the tracker on its hot path. This object is asked once per tracker
   * request, and only by a tracker route.
   */
  async settings(): Promise<SettingsAnswer> {
    const { sql } = this.directory("settings");

    return { enabled: enabledSetting(sql) };
  }

  /**
   * Turn the tracker's routes on or off. Nothing in the Worker calls this yet: a settings step adds
   * the route and its Settings UI, and this step's tests turn the tracker on here. The value is one
   * idempotent boolean, so it claims no request id and takes no clock, and nothing in the tracker's
   * tables is read, moved or deleted by changing it either way.
   */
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

    // A client whose tracker is off holds no tracker socket: the route refuses a new upgrade while
    // off, and a socket opened while it was on is closed here rather than left receiving nothing.
    if (!enabled) this.closeFeed("The issue tracker is off");

    return { enabled };
  }

  /**
   * Remember a project's issue counts, as that project's own object reported them after a write.
   * This is the directory's cache for the project list's badge, not an authority: the counts live
   * with the issues in the project object, and this row only saves a list from asking every project
   * on every load.
   *
   * It is not a request and claims no request id: two reports of the same write are the same
   * numbers, and a report only moves the row forward in `at`, so two writes racing (or a retried
   * report) cannot put an older count back. A code a rename retired resolves like any other, so a
   * project object still displaying the old code keeps its own row current.
   */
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

  /**
   * The project a session's `issues` tool acts in, or that the tracker is off.
   *
   * This is the one tracker call that names a session, and it is not authentication: Durable Object
   * RPC carries no caller identity, so `actor` is the calling object's own recorded public id (the
   * tool never takes it from model input), `ancestors` the same object's stored parent chain, and
   * the directory trusts them exactly as it trusts the session name a write records. What that can
   * choose is bounded: a session can only name a project it owns, a project an ancestor owns or
   * joined, or GEN — never a project another session owns unless it is in that chain.
   *
   * Resolution is two passes over [actor, ...ancestors]: an OWNED project (`owner_session`) first,
   * then a MEMBER row, then GEN. The actor's own row cannot beat an ancestor's project, so a worker
   * whose first write went to GEN follows its orchestrator once the orchestrator owns a project. A
   * member row is written at most once per session, and only by a write call; a read never writes
   * one, so a session that resolves through its parent or to GEN costs no storage.
   *
   * An active GEN is ensured here if it is somehow missing, so the tool always has a readable home;
   * an archived GEN is not silently unarchived and refuses with a sentence saying so. Off answers
   * `{ enabled: false }` and touches nothing else; a directory object from the build before this
   * method has none of it, and the tool refuses as it does for any unreadable answer.
   */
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

    // Two passes over the same family list, in the decided order: an OWNED project anywhere in
    // [actor, ...ancestors] first, then a MEMBER row anywhere in that list, then GEN. An actor's
    // member row (for example one written by its first write to GEN) must never beat a project its
    // orchestrator owns now.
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

    // Only a session with no owned or member project needs GEN. An archived GEN therefore blocks
    // that fallback (and list/settings/feed), while a session in its own project and per-project
    // routes keep working.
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

  /**
   * Claim a code for a new project. The claim and the answer's record are one transaction: the row
   * exists in `project` and the answer exists in `request` before this returns, so a retried call
   * with the same `requestId` gets that exact answer back, and a call whose code is taken leaves
   * neither. Codes are stored upper-case and unique case-insensitively — and a code a rename
   * retired stays taken, so an old id never starts naming a different project.
   */
  async createProject(now: number, value: typeof CreateProject.Type): Promise<ProjectAnswer> {
    // The role, and so the object's name, is settled before any input is read: a wrong-role or
    // unnamed object refuses as that, never as a bad clock or a bad body.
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

    // An owner is compared byte for byte with the id a session object records, so a value that is
    // not a canonical public id could never match: refuse it here rather than store an owner that
    // owns nothing.
    if (ownerSession !== undefined && owner === undefined)
      throw new Error(`${CREATE_PROJECT_RULE} (failed: ownerSession)`);

    // One project per orchestrator: a second project naming the same session would make "the
    // project this session owns" ambiguous, and the lookup that resolves it would answer one of
    // them by accident.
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
      // A created project is never the general one: GEN is reserved and only the bootstrap mints it.
      isGeneral: false,
      createdAt: at,
      archivedAt: null,
      objectName: objectNameOf(code, null),
      // A project is born with no issues: its counts are known, and they are zero.
      counts: { needsYou: 0, inReview: 0, done: 0 },
    };

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(sql, decoded.value.requestId, CREATE_PROJECT);

      if (prior !== undefined)
        return storedProjectAnswer(replay(StoredProjectAnswer, prior, decoded.value.requestId));

      const taken =
        sql.exec("SELECT 1 FROM project WHERE code = ?", code).toArray()[0] !== undefined;

      if (taken) throw new Error(`Project \`${code}\` already exists`);

      // A retired code still names the project it belonged to, so it is never handed out again.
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

  /**
   * The general project, created once: the home for items from sessions outside any orchestrator
   * and for the chief's own. `GEN` is reserved, so only this call mints it; a second call — from
   * anywhere, with any request id — answers the project that already exists, and a general project
   * whose code was later renamed is still found through the alias.
   */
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

    // Only the internal bootstrap id may bypass the switch; a caller cannot spell a new one.
    if (bootstrap === true && requestId !== GENERAL_BOOTSTRAP_REQUEST)
      throw new Error("The bootstrap request id is reserved.");

    // An ordinary call is a tracker request: off creates nothing. The internal bootstrap is the
    // one exception, because turning the switch on has to file GEN just before it stores `true`.
    if (bootstrap !== true && !enabledSetting(sql)) throw new Error("The issue tracker is off.");

    return this.ctx.storage.transactionSync(() => {
      // The project is the authority, not the request log: a GEN that is missing is recreated even
      // if a previous answer was recorded for this request id (a rollback or a manual delete must
      // not leave "on" with no general project). An archived GEN is not "on": it is never
      // unarchived silently, and the request that asked answers what to do.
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

  /**
   * Change a project's title (its display name) or description; its code is what `renameProjectCode`
   * changes and the two are deliberately separate calls. A call that changes nothing is a no-op
   * answer, not an error, and still claims its request id.
   */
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

  /** Hide a project from the list until it is unarchived; archiving twice answers the same row. */
  async archiveProject(now: number, value: typeof ArchiveProject.Type): Promise<ProjectAnswer> {
    return this.setArchived("archiveProject", (at) => at, now, value, ARCHIVE_PROJECT);
  }

  /** Put an archived project back in the list; unarchiving one that is not archived is a no-op. */
  async unarchiveProject(now: number, value: typeof ArchiveProject.Type): Promise<ProjectAnswer> {
    return this.setArchived("unarchiveProject", () => null, now, value, UNARCHIVE_PROJECT);
  }

  /** Archive and unarchive differ only in the column's new value. */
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

      // GEN is the tracker's home, by its current code or after a rename; unarchive is still
      // allowed for a store an older build left archived.
      if (kind === ARCHIVE_PROJECT && isGeneralProject(row))
        throw new Error(GENERAL_ARCHIVE_REFUSAL);

      const wanted = moment(at);

      // Archiving an archived project keeps the moment it happened; unarchiving a live one keeps
      // it live. Either way the answer is the row as it stands, and nothing is written.
      const changed = wanted === null ? row.archived_at !== null : row.archived_at === null;

      if (changed) sql.exec("UPDATE project SET archived_at = ? WHERE code = ?", wanted, row.code);

      const answer = {
        project: changed ? projectRecord({ ...row, archived_at: wanted }) : projectRecord(row),
      };

      this.record(sql, requestId, kind, answer, at);

      return answer;
    });
  }

  /**
   * Give a project an owner session, move it to another one, or clear it (`session: null`). The
   * owner is what a session's `issues` tool resolves first (`issuesAccess`): a session that owns a
   * project writes there, and the workers it starts resolve to it through the family chain, so this
   * is how an EXISTING session is made the home of an EXISTING project. The project's object and
   * its issues are not touched: what the old owner already filed stays, and the member row its
   * ownership wrote is removed, so a cleared or moved owner stops resolving there.
   *
   * Only the tracker's own HTTP route calls this, and that route is the signed-in owner's alone: a
   * session's `issues` tool has no action for it, so no session can make itself (or another) the
   * owner of a project. The session named must be an id a session's stored identity can be — a
   * public id in `parsePublicId`'s canonical form (`src/session-id.ts`) — and it is stored in that
   * canonical form, because `issuesAccess` compares the column with the id a session object
   * records, byte for byte. Anything else is refused as a bad input, before storage is read. A
   * conversation with no public alias resolves by its decimal id (`issuesFamilyIds` in agent.ts),
   * which is not a public id, so such a session cannot be named here; every orchestrator the web
   * app starts is minted with one, which is the list the dialog offers.
   *
   * The general project is everyone's fallback and cannot be owned; an archived project is refused
   * until it is unarchived (the refusal says so), because changing who resolves to a project nobody
   * lists is not what the route is for; and a session owns at most one project, the same rule
   * `createProject` applies. Setting the owner a project already has is a
   * no-op success that still claims its request id, so a retry of a create-then-own is one write.
   *
   * The answer and the request id are one transaction, exactly like every other write here: a
   * retry with the same id replays the answer the first call wrote, even if storage changed since.
   */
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

      // The stored id is the canonical one, because a session object records that form and
      // `issuesAccess` compares this column with it byte for byte.
      if (parsed === undefined) throw new Error(`${SET_PROJECT_OWNER_RULE} (failed: session)`);

      session = parsed;
    }

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(sql, requestId, SET_PROJECT_OWNER);

      if (prior !== undefined)
        return storedProjectAnswer(replay(StoredProjectAnswer, prior, requestId));

      const row = findProject(sql, code);

      if (row === undefined) throw projectNotFound(code);

      // GEN is the fallback every session without an owned or member project resolves to, so an
      // owner would turn it into that one session's project. There is no state to fix here.
      if (isGeneralProject(row)) throw new Error(GENERAL_OWNER_REFUSAL);

      // A project write on an archived project is refused (rename and update too): unarchive it
      // first, which this says, rather than changing what a project nobody lists resolves to. One
      // exception: CLEARING the owner. A session may own only one project, so refusing to let one
      // go would strand the session on a project nobody lists; clearing takes nothing away from a
      // project that is already out of the tracker, and setting a new owner is still refused.
      if (row.archived_at !== null && session !== null)
        throw new Error(`Project \`${row.code}\` is archived; unarchive it first`);

      // One project per session, the rule `createProject` applies: a second would make "the project
      // this session owns" ambiguous, and `issuesAccess` would answer one of them by accident.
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
        // This assumes no direct-join feature: every membership here comes from ownership.
        // Changing (or clearing) the owner revokes EVERY member row that resolves into this
        // project: a worker's `via = 'parent'` row was written because its parent owned the
        // project, so leaving it would let the old owner's workers keep writing there after the
        // move. Rows for other projects (GEN's fallback included) are untouched. A former member
        // that still resolves to the project — the new owner or one of its workers — writes a
        // fresh row on its next write; anyone else falls back to general.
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

  /**
   * Rename a project's code without moving a byte of its data. One directory transaction: the
   * `project` row takes the new code, keeps (or may keep) the object that holds its data, and the
   * old code becomes an alias of that object, so `ACME-12` still resolves to the issue now called
   * `ZENO-12`.
   *
   * The new code must be free: not reserved, not another project's current code, and not a retired
   * code of another project. A project may take back one of its own retired codes. Renaming to the
   * code the project already has changes nothing and answers the row.
   *
   * Each rename bumps the project's `codeRevision`, which the answer reports and `setCode` must
   * carry: that is what stops a delayed sync from undoing a newer rename. The project object learns
   * its new code in that second, idempotent call; see the class comment for what a lost call costs.
   */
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
        // The code did not move, so neither does the revision a sync is keyed by.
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

        // Taking back one of its own retired codes: the code becomes current again, so its alias
        // row goes and the row written below replaces it with the code being retired now.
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

  /**
   * The code a caller should use, the object holding that project's data, the rename revision
   * that code is at, and its archive moment: the one call that answers a current code and a
   * retired one alike. A missing GEN is bootstrapped when the tracker is enabled, so a direct
   * route does not depend on another request creating it; a code nothing ever had is refused like
   * any other missing project.
   */
  async resolve(value: typeof Resolve.Type): Promise<ResolveAnswer> {
    const { sql } = this.directory("resolve");
    const decoded = Schema.decodeUnknownOption(Resolve)(value);

    if (Option.isNone(decoded))
      throw new Error(`${RESOLVE_RULE} (failed: ${failedFields(Resolve.fields, value)})`);

    const code = decoded.value.code.toUpperCase();
    const row = findProject(sql, code);

    // A fresh deployment can be asked for GEN before any tracker path has bootstrapped it. Reuse
    // the internal bootstrap here, but only while the tracker is enabled: `resolve` is the one
    // directory call a project route makes before its object, and it must not mint a tracker home
    // for an off deployment.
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

  /**
   * This project's identity, schema version, the rename revision it has applied and the counts a
   * header shows. A caller may name the code it means to talk to; a project object accepts the code
   * it answers under and the code its name gave it, because the name is its identity and a code
   * passed over RPC never decides which project answers. Comparing `codeRevision` here with the
   * directory's `resolve` answer is how a caller sees that a rename's sync has not landed yet.
   */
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

  /**
   * Record the code the directory now names this project by, so its answers show the new visible
   * ids. The directory is the authority and this object cannot read it: a caller that renamed makes
   * this second call, idempotently, naming the `revision` the rename answered.
   *
   * A rename revision only ever moves forward. A sync older than the one already applied writes
   * nothing and answers the code and revision this object is actually showing, so a delayed sync
   * cannot undo a newer rename (and the caller sees the mismatch in the answer rather than an
   * error it can never clear). A lost sync costs only the display — the old code still resolves
   * through the directory's alias, this object still answers under the code its name gave it, and
   * repeating the call with the newest revision fixes the rest.
   *
   * The revision must therefore come from the directory's own rename answer, which is why the only
   * caller is that rename path (a later step) reading the row the directory just wrote. A revision
   * too HIGH is applied and cannot then be repaired by a later, correct sync — a lower revision is
   * refused as old by design — so an invented revision strands this object on a display code the
   * directory does not use until the project is next renamed. `describe` and `resolve` reporting the
   * revision is how that is noticed.
   */
  async setCode(now: number, value: typeof SetCode.Type): Promise<CodeAnswer> {
    const project = this.project("setCode");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(SetCode)(value);

    if (Option.isNone(decoded))
      throw new Error(`${SET_CODE_RULE} (failed: ${failedFields(SetCode.fields, value)})`);

    const { requestId } = decoded.value;
    const code = decoded.value.code.toUpperCase();
    const revision = decoded.value.revision;

    // A code the directory could never have handed out is a caller bug, not a sync: the directory
    // never renames a project to a reserved code.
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

  /**
   * Open an issue. Its number comes from the sequence issues and epics share, so `ACME-12` is one
   * item and a rename changes the code in that visible id, never the number.
   *
   * `author` is an opaque string the caller supplies (a session's public id, or `owner`); this
   * class does not authenticate it. An issue opens `in review` unless the caller says otherwise; a
   * create is not a status change, so it records no `status_by`, and `done_at` is set only when it
   * opens already done.
   *
   * A `comment` given here is stored in the SAME transaction as the issue, so a create never leaves
   * an issue without the comment it was opened with, and a retry replays the recorded issue answer
   * (no second comment). An issue opened `needs you` needs that comment, exactly as an update that
   * moves one there does: it is the one state where the person is being asked for something, so it
   * always says what. The refusal is the update path's own wording, and it writes nothing.
   */
  async createIssue(now: number, value: typeof CreateIssue.Type): Promise<IssueAnswer> {
    const project = this.project("createIssue");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(CreateIssue)(value);

    if (Option.isNone(decoded))
      throw new Error(`${CREATE_ISSUE_RULE} (failed: ${failedFields(CreateIssue.fields, value)})`);

    const input = decoded.value;

    const result = this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, CREATE_ISSUE);

      if (prior !== undefined) {
        const answer = storedIssueAnswer(replay(StoredIssueAnswer, prior, input.requestId));

        return {
          answer: { ...answer, comment: answer.comment ?? null },
          counts: projectStatusCounts(project.sql),
        };
      }

      // An epic this call names must exist before a number is spent on the issue.
      if (input.epicNumber !== undefined && epicRow(project.sql, input.epicNumber) === undefined)
        throw epicNotFound(project.code, input.epicNumber);

      const status = input.status ?? "in review";

      // The same rule an update enforces, in the same words, before a number is spent or a row is
      // written: an issue that needs the person says what it needs.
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

      // The comment is the issue's own first one, written by the same transaction: a create that
      // returns has both, and a retry returns the answer already recorded above without a second.
      // The answer names it, which is how a caller knows a build that understands `comment` wrote
      // it: an older object drops the field and answers no comment, and the caller finishes the
      // job itself (src/projects-routes.ts, src/agent.ts, web/src/lib/issues.ts).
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

  /**
   * One issue, its thread and the pull requests linked to it. The thread is paged by comment id,
   * oldest first, `limit` comments a page (20 unless the caller asks for fewer, never more than
   * 100): the answer's `nextAfter` is the id to pass back, or null for the last page. Linked pulls
   * are read here and written by `linkPull`/`unlinkPull`.
   */
  async getIssue(value: typeof GetIssue.Type): Promise<IssueThreadAnswer> {
    const project = this.project("getIssue");
    const decoded = Schema.decodeUnknownOption(GetIssue)(value);

    if (Option.isNone(decoded))
      throw new Error(`${GET_ISSUE_RULE} (failed: ${failedFields(GetIssue.fields, value)})`);

    const row = issueRow(project.sql, decoded.value.number);

    if (row === undefined) throw issueNotFound(project.code, decoded.value.number);

    const limit = pageLimit(decoded.value.limit);

    // One query carries the outbox's terminal state too (it is the same row set a thread read
    // already needs, not a second round trip).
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

  /**
   * A page of issues, newest update first within the status a caller names (and across all of them
   * when it names none), with the counts the whole project shows.
   *
   * The order is `updated_at DESC, number DESC`, so it is total for the rows as they are: two
   * issues written in the same millisecond keep a fixed relative order. `nextAfter` carries the
   * cursor; a page asks for 20 by default and never gets more than 100.
   *
   * This is a LIVE activity list, not a snapshot, and the difference matters to a caller that pages
   * through everything. A write never lowers an issue's `updated_at` (see `updateIssue` and
   * `addComment`), so what a traversal can do is exact:
   *
   * - NOTHING REPEATS. A row's position only moves up or stays put, so a row already returned (it
   *   was at or above the cursor) can never come back below it on a later page.
   * - A row is SKIPPED only by moving above the cursor, which means it was still unread (below the
   *   cursor) and gained activity — a comment or a status change — between two pages. It is then at
   *   the top of the list, so a screen that refreshes from page one shows it, and a traversal that
   *   must see everything starts after the activity stops or reads page one again when it finishes.
   * - An untouched row keeps its exact position (the `number` tie-break gives equal `updated_at`
   *   values a fixed order). A NEW issue is returned by the rest of this traversal only when it
   *   lands BELOW the cursor, and then exactly once, in its place. A new issue newer than the
   *   cursor is ABOVE it and the rest of this traversal does not see it at all — like a row that
   *   moved up, it is at the top, and the next read from page one is what shows it. These pages are
   *   therefore not a complete listing of a project that is being written to.
   *
   * An order that never moves (by creation) would be a second order for a later step to add; it is
   * not what this screen wants, and it would not show activity either.
   */
  async listIssues(value: typeof ListIssues.Type = {}): Promise<IssueListAnswer> {
    const project = this.project("listIssues");
    const decoded = Schema.decodeUnknownOption(ListIssues)(value);

    if (Option.isNone(decoded))
      throw new Error(`${LIST_ISSUES_RULE} (failed: ${failedFields(ListIssues.fields, value)})`);

    const { status, after } = decoded.value;
    const limit = pageLimit(decoded.value.limit);

    const clauses: string[] = [];
    const bindings: (string | number)[] = [];

    if (status !== undefined) {
      clauses.push("status = ?");
      bindings.push(status);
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

  /**
   * Change an issue and, optionally, say why in the same call.
   *
   * A status change records who set it (`status_by`) and sets `done_at` when the issue arrives at
   * `done` and clears it when it leaves; moving an issue TO `needs you` needs a non-empty `comment`
   * in the same call, which is stored as a comment in the same transaction (that is the one state
   * where the person is being asked for something, so it always says what). A comment on any other
   * update is stored too. An update that changes nothing is a no-op answer, not an error, and still
   * claims its request id.
   *
   * A comment is activity on the issue, so it moves `updated_at` — the list is ordered by it — even
   * when no field changed, and never below the value it already has (see `updatedAt` below). The
   * comment's own `created_at` is the caller's instant as given: a thread is ordered by its ids, so
   * it has no such hazard, and it is the moment the writer reported.
   */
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

  /**
   * The person's issue update, from the tracker's HTTP route: `updateIssue`'s write exactly, plus
   * an `owner_reply` outbox row in the SAME transaction when this call wrote a comment and its
   * stored author is {@link TRACKER_OWNER}. A PATCH that only moves the status or the fields writes
   * no comment and so no row; a PATCH that carries a comment — with or without a status change —
   * wakes the project's session once, exactly as `ownerReply` does for a plain comment.
   *
   * Arming and replay are `ownerReply`'s: one alarm set before the commit, one after, and a retried
   * request id replays its stored answer with no second row.
   */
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

  /** The one issue transaction both public update methods share. */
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

      // An epic this call names must exist in this project before the issue joins it; null clears
      // the membership, and omitting the field keeps the one the issue already has.
      if (input.epicNumber !== undefined && input.epicNumber !== null) {
        if (epicRow(project.sql, input.epicNumber) === undefined)
          throw epicNotFound(project.code, input.epicNumber);
      }

      const epicNumber = input.epicNumber === undefined ? current.epicNumber : input.epicNumber;
      const epicChanged = epicNumber !== current.epicNumber;

      // The one transition that has to explain itself: a person is being asked for something.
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

      // A write never lowers `updated_at`, even when the caller's clock is behind: the list is
      // ordered by it, so a value that went backwards would move an issue below a cursor an open
      // traversal has already passed and the same traversal would return it twice. `done_at` is
      // NOT clamped: it says when the issue moved to `done`, nothing orders by it, and clamping it
      // would report a moment the transition did not happen. `epic_number` is not `done_at`: it is
      // just a field of the row, so `null` clears it exactly.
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

      // The same rule `ownerReply` applies: a PERSON'S comment on an ISSUE, in the transaction that
      // wrote it. `by` (not `author`) is an issue update's writer; a tool's update passes its own
      // session id, never TRACKER_OWNER, and writes no row.
      if (wake && comment !== null && input.by === TRACKER_OWNER) {
        insertOwnerReply(project.sql, comment.id, at);
        pruneOwnerReplies(project.sql, at);
      }

      this.record(project.sql, input.requestId, UPDATE_ISSUE, answer, at);

      return { answer, counts: projectStatusCounts(project.sql) };
    });

    return result;
  }

  /**
   * Link the session a spawn started from this issue. The spawn names a session's public id; this
   * object does not authenticate it, exactly as it does not authenticate an author. One session is
   * remembered per issue, so a retry of the same spawn (the same request id) is the same answer and
   * a later spawn from the same issue replaces the link. Linking is activity: `updated_at` moves
   * forward, never back, so the issue list shows it where a status change would.
   */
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

  /**
   * Say something on an issue or an epic, in a transaction that also moves that item's
   * `updated_at` forward (a comment is activity, and both the issue list and the epic list are
   * ordered by it; a clock behind the current value leaves it where it is). The item must exist:
   * an issue number and an epic number share one sequence, so the kind a caller names decides
   * which one it meant, and a missing one is that kind's "not found".
   *
   * This is the `issues` tool's path (and every other caller that is not the person's HTTP route):
   * it writes NO owner-reply row, so a comment an agent writes can never wake a session.
   */
  async addComment(now: number, value: typeof AddComment.Type): Promise<CommentAnswer> {
    const project = this.project("addComment");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(AddComment)(value);

    if (Option.isNone(decoded))
      throw new Error(`${ADD_COMMENT_RULE} (failed: ${failedFields(AddComment.fields, value)})`);

    return this.commentWrite(project, decoded.value, at, false);
  }

  /**
   * The person's comment, from the tracker's HTTP route: the same write as `addComment`, and in the
   * SAME transaction one `owner_reply` outbox row for an issue's comment whose stored author is
   * {@link TRACKER_OWNER}. Epics never wake, and a comment written by a session's `issues` tool has
   * no row whether it arrives here or through `addComment` (it passes its own session id, never the
   * human constant).
   *
   * The object cannot tell its callers apart: a direct RPC to this method spelling
   * `author: TRACKER_OWNER` writes a deliverable row exactly as the route does. What is true is
   * narrower: the signed-in route sets the author and never reads one from the body, and the
   * `issues` tool cannot reach this author. A review tripwire over `src/` checks that caller rule;
   * it is not a provenance proof. See test/project-reply.test.ts's `residual:` case.
   *
   * The alarm is armed BEFORE the transaction commits (`armOwnerReply`): a crash between the commit
   * and any later bookkeeping still leaves one alarm set, and an alarm that finds nothing is a
   * no-op. After the write the alarm is pointed at the earliest due row.
   */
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

  /** A skewed create's follow-up uses the derived id, even through the ordinary reply route. */
  private async isIssueCreateComment(sql: SqlStorage, issue: number, requestId: string) {
    // The immutable create receipt has already committed; no caller flag decides whether to wake.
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

  /** The one comment transaction both public comment methods share. */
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

      // MAX, never the argument: a comment written with a clock behind the item's own activity
      // must not move it below a cursor it has already been paged past. The comment's `created_at`
      // stays as given — a thread is ordered by comment id, not by time.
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

      // The wake is for a person's ISSUE comment only. The author is the stored field S1 turns on:
      // a forged call to this method naming an agent's id writes the comment and no row.
      if (wake && input.itemKind === "issue" && input.author === TRACKER_OWNER) {
        insertOwnerReply(project.sql, comment.id, at);
        pruneOwnerReplies(project.sql, at);
      }

      const answer = { comment };

      this.record(project.sql, input.requestId, ADD_COMMENT, answer, at);

      return answer;
    });
  }

  /**
   * Open an epic. Its number comes from the sequence issues and epics share, so one number names
   * exactly one item in the project. An epic has no status of its own: every read folds one from
   * its issues (`epicStatus`), and it starts with none, which reads as `needs you`.
   *
   * A `comment` given here is stored in the SAME transaction as the epic (the same rule an issue
   * create follows), so a create never returns having dropped what it was told, and a retry replays
   * the recorded epic answer without writing a second comment.
   */
  async createEpic(now: number, value: typeof CreateEpic.Type): Promise<EpicAnswer> {
    const project = this.project("createEpic");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(CreateEpic)(value);

    if (Option.isNone(decoded))
      throw new Error(`${CREATE_EPIC_RULE} (failed: ${failedFields(CreateEpic.fields, value)})`);

    const input = decoded.value;

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, CREATE_EPIC);

      if (prior !== undefined) {
        const answer = replay(StoredEpicAnswer, prior, input.requestId);

        return { ...answer, comment: answer.comment ?? null };
      }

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

  /**
   * Change an epic's title or description and, optionally, say why in the same call. There is no
   * status to set: an epic's status is derived from its issues on every read, so moving it means
   * moving its issues. An update that changes nothing is a no-op answer, not an error, and still
   * claims its request id.
   */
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

  /**
   * One epic, its derived status and counts, and one page of its comments (paged by comment id
   * exactly as an issue's thread is). Epics have no linked pull requests of their own: a pull
   * request belongs to an issue.
   */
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

  /**
   * A page of epics, newest number first (the order they were opened in), 20 unless the caller
   * asks for fewer and never more than 100. `after` is the previous page's `nextAfter` — an epic
   * number — so a traversal sees every epic that existed when it started and nothing twice.
   */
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

  /**
   * Link a pull request to an issue. The link is the `owner/repository` and number a caller names:
   * no GitHub call is made and no state is read, so the rest of the record stays null until a
   * read-back step fills it. Repository names are case-insensitive on GitHub, so the stored
   * spelling is lower-case and the same pull request linked twice is one link, not two.
   *
   * One issue links at most `PULL_LINKS_MAX` pull requests: a twenty-first distinct link is
   * refused rather than letting the thread grow without a bound.
   */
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

  /**
   * Remove a pull request link from an issue. Unlinking one that is not linked is a no-op answer
   * (`removed: false`), not an error: the end state the caller asked for is the state it gets.
   */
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

  /**
   * Which session the tracker directory has assigned to one project OBJECT, and whether it is the
   * general project. This is the one read `Agent.trackerReply` makes before it may deliver: the
   * recipient comes from here, never from the caller, and a project object the directory has no row
   * for answers `found: false` (a transient failure for `owner`, never "unassigned").
   *
   * The lookup is by the object's name (`object_name`, recorded for good at the first rename, and
   * `project-<code>` while a project has never been renamed), which is the object's identity. The
   * general project is recognised the same way: its object is `project-GEN` for good, even after a
   * rename changes the code it displays.
   */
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

  /**
   * Claim one genuinely pending owner reply for `Agent.trackerReply`, and answer everything the
   * message needs — the comment itself (with its STORED author), the issue's title and status, and
   * the project's current code — or `none`.
   *
   * `none` makes no outbox write if the row is missing, terminal, not due, live-claimed, or its
   * comment is not by {@link TRACKER_OWNER} on the named issue. If the delivery window has elapsed
   * or the issue is gone, the row also moves to a visible terminal failure.
   *
   * A claim is pending → claimed with `claim + 1` as its token. After {@link OWNER_REPLY_LEASE}
   * an alarm may claim it again (the request id `Agent.trackerReply` derives is stable, so
   * the prompt path dedupes the second attempt). The lease alarm is set BEFORE this transaction
   * commits: a crash right after the claim still leaves one armed.
   */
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

      // S1's stored field, checked here and not by the caller: `author` is what the comment row says,
      // and only the tracker's human-owner constant may be delivered. `item_kind`/`item_number` are
      // what tie the comment to the issue the caller named.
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

      // A row before its next due instant is not claimable, and this writes nothing: only the
      // owner's Retry (which sets `next_at` to now) may pull a failed reply forward, so a direct
      // caller cannot jump the backoff and walk `attempts` to `gave-up` inside the 24 h window.
      if (row.state === OWNER_REPLY_PENDING && row.next_at > at) return { state: "none" };

      // `claim` is the token; `attempts` counts transient failures only, so the backoff ladder
      // never skips a rung because a claim was made. `session` is recorded once, so a lease retry
      // after an ownership change still targets the session the first attempt resolved.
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

  /** Pin a replacement before sending to it, only on the explicit Retry's still-live claim. */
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

  /**
   * Mark the delivery attempt `attempt` of one owner reply finished. Only the CURRENT claim may
   * settle a row: a stale or forged attempt (the token never came from this row's latest claim)
   * changes nothing and answers `applied: false`. `delivered` and terminal failures are
   * final; `transient` returns the row to `pending` at the backoff ladder's next instant, or fails
   * it `gave-up` once the row's 24 h window is spent. The failure time is capped at the window's
   * end, so an alarm always fires at the deadline that makes the give-up visible.
   */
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

      // The claim token is `claim`; `attempts` is the failure counter and plays no part here.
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
          // A pinned session may already have received a prompt. Pausing must not make an
          // ambiguous delivery look like a confirmed non-delivery.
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

  /**
   * Re-arm a reply whose delivery gave up: the owner's Retry action. Only a `failed` row can be
   * re-armed (a delivered or in-flight one answers the route's 409), and re-arming starts a NEW 24 h
   * window at `at` so a reply that failed once is not immediately given up again. The answer and the
   * request id are one transaction, so a retried POST replays the first answer; a second retry after
   * the reply was delivered again replays "pending" rather than turning into a 409.
   */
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

  /**
   * The outbox's drain: the project object's only alarm. Each due row is one call to
   * `owner.trackerReply({ project, issue, comment })` — identifiers only — and `owner` does the
   * rest (directory, recipient, text, prompt, settle). At most {@link OWNER_REPLY_PER_ALARM} rows
   * are drained per alarm, so one alarm's work is bounded; if more are due the next alarm is set a
   * second later.
   *
   * A call that throws before `owner` claimed the row (an older `owner` without the method, a
   * transport failure) is a transient failure recorded here, with the same ladder and the same 24 h
   * give-up; a row already `claimed` is left to its lease, because `owner` may have sent the prompt
   * and only failed to report the settle. Nothing here ever picks a recipient.
   */
  async alarm(): Promise<void> {
    const project = this.project("alarm");
    const sql = project.sql;
    const name = this.ctx.id.name;

    if (name === undefined) return;

    const at = Date.now();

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
          // Earlier rows may have awaited RPCs; never expire a reply rearmed in the meantime.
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

      // Whatever the call answered, a row STILL pending and due was not claimed (directory or
      // claim failure returns without claiming): one transient failure is recorded here, so the
      // alarm backs off instead of spinning. A claimed row may have prompted already; its lease
      // retries it with the same derived request id, which the conversation dedupes.
      const failed = this.ctx.storage.transactionSync(() =>
        this.ownerReplyRetryOrGiveUp(sql, row.comment_id, at),
      );

      if (failed) await this.announceOwnerReplyFailure(project.code);
    }

    await this.armOwnerReplies();
  }

  /** One transient step for a row this alarm could not claim: backoff, or the visible give-up. */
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

  /** Failures, unlike delivery, change the thread view: invalidate it after the write. */
  private async announceOwnerReplyFailure(code: string) {
    await this.env.PROJECTS.getByName(DIRECTORY)
      .announceProjects({ codes: [code] })
      .catch((cause) =>
        console.warn("projects_owner_reply_announce_failed", exceptionDetails(cause).message),
      );
  }

  /** Set the outbox's alarm to `when`, never moving an earlier one later. */
  private async armOwnerReplyAt(when: number) {
    const current = await this.ctx.storage.getAlarm();

    if (current === null || when < current) await this.ctx.storage.setAlarm(when);
  }

  /** Point the alarm at the earliest open row, or clear it when the outbox has nothing open. */
  private async armOwnerReplies() {
    const due = this.nextOwnerReplyAt();

    if (due === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(due);
  }

  /** The earliest instant an open row needs attention (a pending `next_at` or a claim's lease). */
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
