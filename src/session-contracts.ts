import * as Schema from "effect/Schema";
import { canonicalModel } from "./model-aliases";
import { SPEEDS } from "./model-capabilities";

export const SessionScope = Schema.Literals(["active", "archived", "reviews", "pinned", "all"]);

export type SessionScope = typeof SessionScope.Type;

export const SCOPE_DESCRIPTION_MAX = 240;

export const ScopeDescription = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SCOPE_DESCRIPTION_MAX),
  Schema.makeFilter(
    (text) => (!text.includes("\n") && !text.includes("\r")) || "Expected a single line",
  ),
);

export const ScopeChange = Schema.Struct({
  previous: Schema.NullOr(Schema.String),
  updatedBy: Schema.String,
  updatedAt: Schema.Number,
});

export type ScopeChange = typeof ScopeChange.Type;

export const SavedSession = Schema.Struct({
  id: Schema.String,
  model: Schema.String,

  thinkingLevel: Schema.optional(Schema.String),

  speed: Schema.optional(Schema.Literals(SPEEDS)),

  autoFallback: Schema.optional(Schema.Boolean),

  workerModel: Schema.optional(Schema.String),

  workerThinkingLevel: Schema.optional(Schema.String),
  workerSpeed: Schema.optional(Schema.Literals(SPEEDS)),
  workerAutoFallback: Schema.optional(Schema.Boolean),

  workerFallbackModel: Schema.optional(Schema.String),
  workerFallbackThinkingLevel: Schema.optional(Schema.String),
  workerFallbackSpeed: Schema.optional(Schema.Literals(SPEEDS)),
  title: Schema.String,
  repository: Schema.String,

  chief: Schema.optional(Schema.Boolean),

  orchestrator: Schema.optional(Schema.Boolean),

  area: Schema.optional(Schema.String),
  scopeDescription: Schema.optional(Schema.String),
  scopeChange: Schema.optional(ScopeChange),
  connectionProposal: Schema.optional(Schema.Literal(true)),

  updatedAt: Schema.Number,

  promptedAt: Schema.optional(Schema.Number),
  archived: Schema.optional(Schema.Boolean),

  pinnedAt: Schema.optional(Schema.Number),

  workspaceId: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.Number),

  parentId: Schema.optional(Schema.String),

  sidebarParentId: Schema.optional(Schema.String),

  kept: Schema.optional(Schema.Boolean),

  automation: Schema.optional(Schema.Literal("review")),
  ref: Schema.optional(Schema.String),

  automationRun: Schema.optional(Schema.Struct({ id: Schema.String, name: Schema.String })),

  running: Schema.optional(Schema.Boolean),

  activity: Schema.optional(Schema.String),

  status: Schema.optional(
    Schema.Struct({
      text: Schema.String,
      waitingOn: Schema.Literals(["ci", "session", "schedule", "owner"]),
      at: Schema.Number,
    }),
  ),

  attention: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["question", "pr_ready", "failed"]),
      at: Schema.Number,
      detail: Schema.optional(Schema.String),
    }),
  ),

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

export type PullRequestSummary = {
  state: PullRequestState;
  title?: string | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  changedFiles?: number | undefined;
};

export type SavedSession = typeof SavedSession.Type;

export function currentSessionModels(row: SavedSession): SavedSession {
  const model = canonicalModel(row.model);
  const workerModel = row.workerModel === undefined ? undefined : canonicalModel(row.workerModel);

  const workerFallbackModel =
    row.workerFallbackModel === undefined ? undefined : canonicalModel(row.workerFallbackModel);

  if (
    model === row.model &&
    workerModel === row.workerModel &&
    workerFallbackModel === row.workerFallbackModel
  )
    return row;

  return {
    ...row,
    model,
    ...(workerModel !== undefined && { workerModel }),
    ...(workerFallbackModel !== undefined && { workerFallbackModel }),
  };
}

type SavedSessionTextKey = {
  [K in keyof SavedSession]-?: string extends NonNullable<SavedSession[K]> ? K : never;
}[keyof SavedSession];

export const SESSION_TEXT_FIELDS = [
  "title",
  "repository",
  "area",
  "scopeDescription",
  "ref",
  "activity",
] as const satisfies readonly SavedSessionTextKey[];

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

export type UnclassifiedSessionTextField = Exclude<
  SavedSessionTextKey,
  (typeof SESSION_TEXT_FIELDS)[number] | (typeof SESSION_IDENTIFIER_FIELDS)[number]
>;

export const SESSION_TEXT_FIELDS_CLASSIFIED: UnclassifiedSessionTextField extends never
  ? true
  : false = true;

export const StandingProposalKind = Schema.Literals(["scope", "instructions"]);

export const ProposalKind = Schema.Literals(["scope", "instructions", "connection"]);

export const ProposalDecision = Schema.Union([
  Schema.Struct({ action: Schema.Literal("read"), kind: ProposalKind }),
  Schema.Struct({
    action: Schema.Literals(["apply", "dismiss"]),
    kind: ProposalKind,
    id: Schema.String.check(Schema.isUUID()),
    text: Schema.String,
  }),
]);

export const ProposalPreview = Schema.Struct({
  id: Schema.String,
  kind: StandingProposalKind,
  mode: Schema.Literals(["replace", "append"]),
  text: Schema.String,
  current: Schema.NullOr(Schema.String),
  proposedBy: Schema.String,
  proposedAt: Schema.Number,
});

export const ConnectionProposalPreview = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("connection"),
  name: Schema.String,
  url: Schema.String,
  host: Schema.String,
  proposedBy: Schema.String,
  proposedAt: Schema.Number,
});

export const SessionProposalPreview = Schema.Union([ProposalPreview, ConnectionProposalPreview]);

const SavedConnection = Schema.Struct({
  name: Schema.String,
  alreadySaved: Schema.optional(Schema.Literal(true)),
  status: Schema.optional(Schema.Literals(["connected", "needs-auth", "unreachable"])),
  next: Schema.optional(Schema.String),
});

export const SessionUpdate = Schema.Struct({
  archived: Schema.optional(Schema.Boolean),
  kept: Schema.optional(Schema.Boolean),
  pinned: Schema.optional(Schema.Boolean),

  seen: Schema.optional(Schema.Number),
  scopeDescription: Schema.optional(ScopeDescription),
  restoreScopeAt: Schema.optional(Schema.Number),
  proposal: Schema.optional(ProposalDecision),
}).check(
  Schema.makeFilter((update) =>
    update.proposal !== undefined
      ? Object.values(update).filter((value) => value !== undefined).length === 1 ||
        "A proposal decision must be submitted on its own"
      : update.restoreScopeAt !== undefined && update.scopeDescription !== undefined
        ? "Cannot save and restore a scope at once"
        : Object.values(update).some((value) => value !== undefined)
          ? undefined
          : "Expected archived, kept, pinned, seen, scopeDescription or restoreScopeAt",
  ),
);

export const SessionRename = Schema.Struct({ title: Schema.String });

export const SessionRenameResult = Schema.Struct({
  title: Schema.String,
  previous: Schema.optional(Schema.String),
});

export const SessionUpdateResult = Schema.Struct({
  archived: Schema.optional(Schema.Boolean),
  kept: Schema.optional(Schema.Boolean),
  pinned: Schema.optional(Schema.Boolean),
  pinnedAt: Schema.optional(Schema.Number),
  seen: Schema.optional(Schema.Number),
  scopeDescription: Schema.optional(Schema.String),
  scopeChange: Schema.optional(Schema.NullOr(ScopeChange)),
  proposal: Schema.optional(Schema.NullOr(SessionProposalPreview)),
  connection: Schema.optional(SavedConnection),
});
