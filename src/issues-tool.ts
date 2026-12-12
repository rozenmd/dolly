import * as Schema from "effect/Schema";

/**
 * The `issues` tool (agent.ts): one tool for the built-in issue tracker, the same tracker the web
 * app's routes read and write. It is deliberately small: ten actions, three statuses, comments,
 * epics and pull request links, and no project administration (creating, renaming or archiving a
 * project stays on the web's HTTP API).
 *
 * The tool never takes the acting session or its parent as input: the session's own object resolves
 * its identity from its stored record, and the tracker's directory resolves the project from that
 * identity. A read may name any project code. A write lands in the session's own project unless the
 * acting session is the chief of staff, the one session allowed to name another project with
 * `project`.
 */

export const ISSUES_TOOL_NAME = "issues";

/** The key a spawn may name: a project code, a hyphen and one positive issue number. */
const ISSUE_KEY = /^([A-Za-z]{3,6})-([1-9][0-9]*)$/;

/** `ACME-12` as the code and number the tracker names, or undefined for anything else. */
export function issueKeyParts(key: string): { code: string; number: number } | undefined {
  const match = ISSUE_KEY.exec(key.trim());

  if (match === null) return undefined;

  return { code: match[1]!.toUpperCase(), number: parseInt(match[2]!, 10) };
}

export const IssuesToolDescription =
  "Read and update the built-in issue tracker: projects, issues, comments, epics and linked pull requests. Writes go to the session's own project; the chief may name another. Writes need a UUID requestId; a retry is the same answer. Keys look like ACME-12. Text is redacted before it is stored.";

/** A non-chief naming another project; `own` is the project its writes resolve to. */
export const issuesOtherProjectRefusal = (own: string) =>
  `Only the chief of staff may write to another project; this session's project is \`${own}\`.`;

const Status = Schema.Literals(["needs you", "in review", "done"]);

const Number = Schema.Int.check(Schema.isGreaterThan(0));

export const IssuesToolInput = Schema.Struct({
  action: Schema.Literals([
    "projects",
    "list",
    "get",
    "create",
    "update",
    "comment",
    "link_pull",
    "unlink_pull",
    "epic_create",
    "epic_update",
  ]),
  /**
   * A project code a read names, or a project a chief writes. A non-chief's write may name only
   * the project it resolves to; any other code is refused.
   */
  project: Schema.optional(Schema.String),
  /** The issue number (`get`, `update`, `comment`, the link actions) or epic number (`epic_update`). */
  number: Schema.optional(Number),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Status),
  /** A comment written with `create`, `epic_create`, `update` or `epic_update`, or `comment`'s body. */
  comment: Schema.optional(Schema.String),
  /** The epic an issue belongs to (`create`, `update`); `null` takes it out of one. */
  epic: Schema.optional(Schema.NullOr(Number)),
  /** `owner/repository` for `link_pull` and `unlink_pull`. */
  repository: Schema.optional(Schema.String),
  pull_number: Schema.optional(Number),
  /** Required by every write: one id, one write and one answer however often it is sent. */
  requestId: Schema.optional(Schema.String),
  /** `list`: the previous page's `nextAfter`, unchanged, continues the traversal. */
  after: Schema.optional(
    Schema.Struct({
      updatedAt: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      number: Number,
    }),
  ),
  limit: Schema.optional(Number),
});

export type IssuesToolInput = typeof IssuesToolInput.Type;

/** The actions that write: every one needs a requestId, the session's project and write access. */
export const ISSUES_WRITE_ACTIONS: ReadonlySet<IssuesToolInput["action"]> = new Set([
  "create",
  "update",
  "comment",
  "link_pull",
  "unlink_pull",
  "epic_create",
  "epic_update",
]);
