import * as Schema from "effect/Schema";
import { SPEEDS } from "./model-capabilities";

/**
 * The list slices the web app loads on demand; `all` is today's full response. `pinned` is a small
 * startup projection of unarchived pinned reviews, not part of the partition.
 */
export const SessionScope = Schema.Literals(["active", "archived", "reviews", "pinned", "all"]);

export type SessionScope = typeof SessionScope.Type;

export const SavedSession = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  /** Pi thinking level; absent for sessions saved before it was reported. */
  thinkingLevel: Schema.optional(Schema.String),
  /** Fast and Ultrafast are ChatGPT service tiers (model-capabilities.ts); absent means standard. */
  speed: Schema.optional(Schema.Literals(SPEEDS)),
  /** Switch subscriptions when this one runs out; absent follows the owner's default. */
  autoFallback: Schema.optional(Schema.Boolean),
  /** The model new children spawn on, the owner's worker model; absent inherits `model`. */
  workerModel: Schema.optional(Schema.String),
  /** The effort, speed and auto-fallback new children start with; absent, as without them. */
  workerThinkingLevel: Schema.optional(Schema.String),
  workerSpeed: Schema.optional(Schema.Literals(SPEEDS)),
  workerAutoFallback: Schema.optional(Schema.Boolean),
  /** The worker fallback: what new children run on when their worker model can't run. */
  workerFallbackModel: Schema.optional(Schema.String),
  workerFallbackThinkingLevel: Schema.optional(Schema.String),
  workerFallbackSpeed: Schema.optional(Schema.Literals(SPEEDS)),
  title: Schema.String,
  repository: Schema.String,
  /** The chief of staff (chief.ts): one per instance, titled by its name, never archived. */
  chief: Schema.optional(Schema.Boolean),
  /** Started as an orchestrator (orchestrator.ts): the sidebar lists it under the chief of staff. */
  orchestrator: Schema.optional(Schema.Boolean),
  /**
   * An orchestrator's area: the first line of the owner's first message, which its briefing says
   * defines what it owns. Unlike the title, renaming the session doesn't change it.
   */
  area: Schema.optional(Schema.String),
  /** The newest message in the transcript from anyone (owner, schedule, CI, another session). */
  updatedAt: Schema.Number,
  /**
   * When the owner last sent this session a message: the sidebar orders by it, so only the
   * owner's prompts move a session. Absent if the owner never has (a spawned worker, say); a
   * session from before it was recorded carries the time the sidebar ordered it by then.
   */
  promptedAt: Schema.optional(Schema.Number),
  archived: Schema.optional(Schema.Boolean),
  /**
   * When the owner pinned this session's workspace to the top of the sidebar; absent if not
   * pinned. Pinned workspaces are listed in the order they were pinned.
   */
  pinnedAt: Schema.optional(Schema.Number),
  /**
   * The workspace grouping the sessions about one piece of work. Spawned sessions belong to
   * their root's workspace; sessions from before workspaces were recorded are their own.
   */
  workspaceId: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.Number),
  /** The session that spawned this one (Pi's ownership edge); absent for top-level sessions. */
  parentId: Schema.optional(Schema.String),
  /**
   * The nearest included ancestor when a scoped list leaves some actual ancestors out, such as
   * an archived worker above an active worker. The sidebar groups under this; `parentId` stays
   * the real owner edge.
   */
  sidebarParentId: Schema.optional(Schema.String),
  /** A spawned session the owner chose to keep in the sidebar. */
  kept: Schema.optional(Schema.Boolean),
  /**
   * What started the session when it wasn't the owner: "review" for an automatic pull request
   * review (a read-only session). The sidebar leaves these out, after OpenSession; they are
   * still reachable by URL, from the review's GitHub links and through the `dolly` tool.
   */
  automation: Schema.optional(Schema.Literal("review")),
  ref: Schema.optional(Schema.String),
  /**
   * The automation whose run started this session (automations.ts); absent otherwise. Unlike
   * reviews, automation runs stay in the sidebar.
   */
  automationRun: Schema.optional(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** The agent has live, non-background work in progress. */
  running: Schema.optional(Schema.Boolean),
  /**
   * What a running session is doing now, in one line worded like its transcript step ("Editing
   * checkout.tsx", "Running pnpm test"; tool-activity.ts). Absent unless running.
   */
  activity: Schema.optional(Schema.String),
  /**
   * Where the session stands (session-status.ts): `text` is the first sentence of the final reply
   * of its latest answered run, redacted, and `at` when that run ended. `waitingOn` is read when
   * listed: "ci" is a pending pr_checks or workflow_run wait, "session" a wait on another
   * session's turn, "schedule" a pending scheduled prompt, and "owner" none of those, so the next
   * move is the owner's. Absent until a run has answered.
   */
  status: Schema.optional(
    Schema.Struct({
      text: Schema.String,
      waitingOn: Schema.Literals(["ci", "session", "schedule", "owner"]),
      at: Schema.Number,
    }),
  ),
  /**
   * Why the owner must act on this session (attention.ts), when they haven't seen it yet: its
   * latest answered run asked them a question (`question`, top-level sessions only), a pull
   * request it opened is verified ready to merge (`pr_ready`), or its latest run failed on a
   * model or harness error (`failed`). `at` is when that happened; `detail` the question or
   * error, redacted. Absent while the session runs, and once the owner opens or prompts it.
   */
  attention: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["question", "pr_ready", "failed"]),
      at: Schema.Number,
      detail: Schema.optional(Schema.String),
    }),
  ),
  /**
   * The latest pull request this session opened. GitHub's state, title and diff
   * size are added when known; the session summary card shows them.
   */
  pullRequest: Schema.optional(
    Schema.Struct({
      repository: Schema.String,
      number: Schema.Number,
      url: Schema.String,
      state: Schema.optional(Schema.Literals(["open", "draft", "merged", "closed"])),
      title: Schema.optional(Schema.String),
      additions: Schema.optional(Schema.Number),
      deletions: Schema.optional(Schema.Number),
      changedFiles: Schema.optional(Schema.Number),
    }),
  ),
});

export type PullRequestState = "open" | "draft" | "merged" | "closed";

/** What one GitHub read of a pull request adds to a session's `pullRequest`. */
export type PullRequestSummary = {
  state: PullRequestState;
  title?: string | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  changedFiles?: number | undefined;
};

export type SavedSession = typeof SavedSession.Type;

/**
 * The free-text fields of a saved session: every field whose type is `string`, so adding one to
 * the struct adds it here. `Agent.redactFacts` must mask each one before `owner` stores a worker's
 * row; the coverage check below refuses to compile until a new field is classified as text or as
 * an identifier (`id`, a model name, a parent id), which is how the list stays in step.
 */
type SavedSessionTextKey = {
  [K in keyof SavedSession]-?: string extends NonNullable<SavedSession[K]> ? K : never;
}[keyof SavedSession];

/** Free text a worker's session row can carry; `redactFacts` masks these top-level fields. */
export const SESSION_TEXT_FIELDS = [
  "title",
  "repository",
  "area",
  "ref",
  "activity",
] as const satisfies readonly SavedSessionTextKey[];

/** Names and classifications, never prose a credential can hide in: not redacted, by design. */
const SESSION_IDENTIFIER_FIELDS = [
  "id",
  "model",
  "thinkingLevel",
  "workerModel",
  "workerThinkingLevel",
  "workerFallbackModel",
  "workerFallbackThinkingLevel",
  "workspaceId",
  "parentId",
  "sidebarParentId",
] as const satisfies readonly SavedSessionTextKey[];

/**
 * Compile-time coverage: every string field of `SavedSession` is either masked or classified as an
 * identifier. A new string field that is neither makes the assignment below a type error.
 */
export type UnclassifiedSessionTextField = Exclude<
  SavedSessionTextKey,
  (typeof SESSION_TEXT_FIELDS)[number] | (typeof SESSION_IDENTIFIER_FIELDS)[number]
>;

export const SESSION_TEXT_FIELDS_CLASSIFIED: UnclassifiedSessionTextField extends never
  ? true
  : false = true;

/**
 * Owner sidebar choices for one session; at least one must be given. One struct, so a
 * malformed field fails the whole update rather than being dropped by another branch.
 */
export const SessionUpdate = Schema.Struct({
  archived: Schema.optional(Schema.Boolean),
  kept: Schema.optional(Schema.Boolean),
  pinned: Schema.optional(Schema.Boolean),
  /**
   * The owner opened the session while it showed attention from this time (`attention.at`):
   * reasons up to then are seen (attention.ts); newer ones stay.
   */
  seen: Schema.optional(Schema.Number),
}).check(
  Schema.makeFilter((update) =>
    Object.values(update).some((value) => value !== undefined)
      ? undefined
      : "Expected archived, kept, pinned or seen",
  ),
);

/**
 * The owner renaming a session (PUT /api/sessions/:id/title). Only the shape is checked here:
 * the title rules are session-title.ts's `exactTitle`, applied by the Agent as for retitle_session.
 */
export const SessionRename = Schema.Struct({ title: Schema.String });

/** A rename the server saved: the title as stored (redacted), and the one it replaced. */
export const SessionRenameResult = Schema.Struct({
  title: Schema.String,
  previous: Schema.optional(Schema.String),
});

/** What a session update applied; `pinnedAt` is the server's pin time when pinned. */
export const SessionUpdateResult = Schema.Struct({
  archived: Schema.optional(Schema.Boolean),
  kept: Schema.optional(Schema.Boolean),
  pinned: Schema.optional(Schema.Boolean),
  pinnedAt: Schema.optional(Schema.Number),
  seen: Schema.optional(Schema.Number),
});
