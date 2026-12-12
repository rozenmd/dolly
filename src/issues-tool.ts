import * as Schema from "effect/Schema";

export const ISSUES_TOOL_NAME = "issues";

const ISSUE_KEY = /^([A-Za-z]{3,6})-([1-9][0-9]*)$/;

export function issueKeyParts(key: string): { code: string; number: number } | undefined {
  const match = ISSUE_KEY.exec(key.trim());

  if (match === null) return undefined;

  return { code: match[1]!.toUpperCase(), number: parseInt(match[2]!, 10) };
}

export const IssuesToolDescription =
  "Read and update the built-in issue tracker: projects, issues, comments, epics and linked pull requests. Writes go to the session's own project; the chief may name another. Writes need a UUID requestId; a retry is the same answer. Keys look like ACME-12. Text is redacted before it is stored.";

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

  project: Schema.optional(Schema.String),
                                                                                                        
  number: Schema.optional(Number),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Status),
                                                                                              
  comment: Schema.optional(Schema.String),
                                                                                       
  epic: Schema.optional(Schema.NullOr(Number)),
                                                              
  repository: Schema.optional(Schema.String),
  pull_number: Schema.optional(Number),
                                                                                            
  requestId: Schema.optional(Schema.String),
                                                                                     
  after: Schema.optional(
    Schema.Struct({
      updatedAt: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      number: Number,
    }),
  ),
  limit: Schema.optional(Number),
});

export type IssuesToolInput = typeof IssuesToolInput.Type;

export const ISSUES_WRITE_ACTIONS: ReadonlySet<IssuesToolInput["action"]> = new Set([
  "create",
  "update",
  "comment",
  "link_pull",
  "unlink_pull",
  "epic_create",
  "epic_update",
]);
