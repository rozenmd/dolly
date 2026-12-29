import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { PullImageEntry } from "./github-images";
import { ScreenshotReference } from "./images";

const Name = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/));

export const Repository = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/),
);

const Ref = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const BranchName = Schema.String.check(
  Schema.isPattern(
    /^(?!refs\/)(?!.*(?:\.\.|\/\/|\/\.|\.lock(?:\/|$)|[./]$))[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/,
  ),
);

const Branch = BranchName;

const Path = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
  Schema.isPattern(
    // oxlint-disable-next-line no-control-regex -- Reject control characters in a portable pattern.
    /^(?!\/)(?!.*\/\/)(?!.*(?:^|\/)\.\.?($|\/))(?!.*\/$)[^\x00-\x1f\x7f-\x9f\\]+$/u,
  ),
);

const WellFormed = Schema.makeFilter((value: string) => value.isWellFormed(), {
  message: "Expected well-formed text",
});

const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));

const PullNumber = Schema.Int.check(Schema.isGreaterThan(0));

const ActionsId = Schema.Int.check(Schema.isGreaterThan(0));

const Page = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100));

const LineNumber = Schema.Int.check(Schema.isGreaterThan(0));

const Side = Schema.Literals(["LEFT", "RIGHT"]);

const CommentBody = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536));

const PullTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

const PullBody = Schema.String.check(Schema.isMaxLength(32_768));

const omittedWhenNull = <A>(schema: Schema.Codec<A>) =>
  Schema.optional(Schema.NullOr(schema)).pipe(
    Schema.decodeTo(
      Schema.optional(schema),
      SchemaTransformation.transformOptional<A | undefined, A | null | undefined>({
        decode: Option.filter(Predicate.isNotNullish),
        encode: (value) => value,
      }),
    ),
  );

export const ReviewComment = Schema.Struct({
  path: Path,
  body: CommentBody,
  line: LineNumber,
  side: Side,
  start_line: omittedWhenNull(LineNumber),
  start_side: omittedWhenNull(Side),
});

export const GitHubAccounts = Schema.Struct({ accounts: Schema.Array(Name) });

export const EnrollRepository = Schema.Struct({ repository: Repository });

export const WorkflowPushSetting = Schema.Struct({
  ...EnrollRepository.fields,
  allowWorkflowPush: Schema.Boolean,
});

export const EnrolledRepository = Schema.Struct({
  fullName: Repository,
  defaultBranch: Schema.String,
  private: Schema.Boolean,
  description: Schema.NullOr(Schema.String),
  workflowPushRepositoryId: Schema.optional(Schema.Int),
});

export const GitHubSetup = Schema.Struct({
  owner: Name,

  ingress: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-zA-Z0-9.-]+(?::443)?\/hooks\/github$/),
  ),
  ownerType: Schema.Literals(["personal", "organization"]),
  repositories: Schema.optional(Schema.Array(Repository).check(Schema.isMinLength(1))),
});

export const MAX_REVIEW_BODY = 65_000;

export const GitHubRequest = Schema.Struct({
  operation: Schema.Union([
    Schema.Struct({ action: Schema.Literal("repositories") }),
    Schema.Struct({
      action: Schema.Literal("read_file"),
      repository: Repository,
      path: Path,
      ref: Ref,

      offset: Schema.optional(LineNumber),
      limit: Schema.optional(LineNumber.check(Schema.isLessThanOrEqualTo(2000))),
    }),
    Schema.Struct({
      action: Schema.Literal("list_files"),
      repository: Repository,
      ref: Ref,

      path: Schema.optional(Path),
      page: Schema.optional(Page),
    }),
    Schema.Struct({
      action: Schema.Literal("create_branch"),
      repository: Repository,
      branch: Branch,
      base: Ref,
    }),
    Schema.Struct({
      action: Schema.Literal("write_file"),
      repository: Repository,
      branch: Branch,
      path: Path,
      content: Schema.String,
      message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      sha: Schema.optional(Sha),
    }),
    Schema.Struct({
      action: Schema.Literal("open_pull_request"),
      repository: Repository,
      branch: Branch,
      base: Ref,
      title: PullTitle,
      body: PullBody,
    }),
    Schema.Struct({
      action: Schema.Literal("update_pull_request"),
      repository: Repository,
      number: PullNumber,
      title: Schema.optional(PullTitle),

      body: Schema.optional(PullBody),
    }),
    Schema.Struct({
      action: Schema.Literal("close_pull_request"),
      repository: Repository,
      number: PullNumber,
      comment: Schema.optional(PullBody.check(Schema.isMinLength(1))),
    }),
    Schema.Struct({
      action: Schema.Literal("upload_screenshot"),
      repository: Repository,
      number: PullNumber,
      image: ScreenshotReference,
      caption: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
    }),
    Schema.Struct({
      action: Schema.Literal("mark_pull_request_ready"),
      repository: Repository,
      number: PullNumber,
    }),
    Schema.Struct({
      action: Schema.Literal("convert_pull_request_to_draft"),
      repository: Repository,
      number: PullNumber,
    }),
    Schema.Struct({
      action: Schema.Literal("read_pull_request"),
      repository: Repository,
      number: PullNumber,
    }),
    Schema.Struct({
      action: Schema.Literal("list_pull_request_images"),
      repository: Repository,
      number: PullNumber,
      page: Schema.optional(Page),
    }),
    Schema.Struct({
      action: Schema.Literal("list_pull_request_files"),
      repository: Repository,
      number: PullNumber,
      page: Schema.optional(Page),
    }),
    Schema.Struct({
      action: Schema.Literal("list_pull_request_comments"),
      repository: Repository,
      number: PullNumber,

      page: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      filter: Schema.optional(Schema.Literals(["all", "unresolved"])),
    }),
    Schema.Struct({
      action: Schema.Literal("read_pull_request_checks"),
      repository: Repository,
      number: PullNumber,
    }),
    Schema.Struct({
      action: Schema.Literal("list_workflow_runs"),
      repository: Repository,
      workflow: Schema.optional(
        Schema.Union([
          ActionsId,
          Path.check(
            Schema.isMaxLength(255),
            Schema.isPattern(/^(?:[1-9][0-9]{0,18}|[^/]+\.ya?ml)$/),
            WellFormed,
          ),
        ]),
      ),
      branch: Schema.optional(BranchName),
      head_sha: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{40}$/))),
      event: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/))),
      page: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      per_page: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 25 }))),
    }),
    Schema.Struct({
      action: Schema.Literal("list_workflow_jobs"),
      repository: Repository,
      run_id: ActionsId,
    }),
    Schema.Struct({
      action: Schema.Literal("read_job_log"),
      repository: Repository,
      job_id: ActionsId,
      offset: Schema.optional(LineNumber),
      limit: Schema.optional(LineNumber.check(Schema.isLessThanOrEqualTo(2000))),
    }),
    Schema.Struct({
      action: Schema.Literal("create_review"),
      repository: Repository,
      number: PullNumber,

      commit_id: Sha,
      body: Schema.String.check(Schema.isMaxLength(MAX_REVIEW_BODY)),

      event: Schema.Literals(["COMMENT", "PENDING"]),
      comments: Schema.Array(ReviewComment).check(Schema.isMaxLength(50)),
    }),
    Schema.Struct({
      action: Schema.Literal("reply_to_review_comment"),
      repository: Repository,
      number: PullNumber,
      comment_id: PullNumber,
      body: CommentBody,
    }),
    Schema.Struct({
      action: Schema.Literal("resolve_review_thread"),
      repository: Repository,
      number: PullNumber,
      comment_id: PullNumber,
    }),
  ]),
});

export const GitHubResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("repositories"), repositories: Schema.Array(Repository) }),
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: Schema.String,
    sha: Sha,
    content: Schema.String,

    lines: Schema.optional(Schema.String),
    nextOffset: Schema.optional(Schema.Number),
    note: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("symlink"),
    path: Schema.String,
    target: Schema.String,
    truncated: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ kind: Schema.Literal("branch"), name: Schema.String, sha: Sha }),
  Schema.Struct({ kind: Schema.Literal("commit"), sha: Sha }),
  Schema.Struct({
    kind: Schema.Literal("pull_request"),
    number: Schema.Number,
    url: Schema.String,

    draft: Schema.optional(Schema.Boolean),

    note: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literals([
      "files",
      "pull_request_details",
      "pull_request_files",
      "pull_request_comments",
      "pull_request_checks",
      "workflow_runs",
      "workflow_jobs",
      "job_log",
      "review",
      "review_comment",
      "review_thread",
      "screenshot",
    ]),
    data: Schema.Unknown,
  }),
  Schema.Struct({
    kind: Schema.Literal("pull_request_images"),
    data: Schema.Struct({
      repository: Schema.String,
      number: Schema.Number,
      page: Schema.Number,
      page_size: Schema.Number,
      total: Schema.Number,
      next_page: Schema.NullOr(Schema.Number),
      note: Schema.String,
      images: Schema.Array(PullImageEntry),
    }),
  }),
]);

export const IntegrationFailure = Schema.Struct({
  ok: Schema.Literal(false),
  code: Schema.String,
  message: Schema.String,
});

export const GitHubReply = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), result: GitHubResult }),
  IntegrationFailure,
]);
