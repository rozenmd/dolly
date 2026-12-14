import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SavedSession } from "../src/lib/api";

export const instructionsPath = "/settings/instructions";
export const instructionsApi = "/api/instructions";

export const instructionSessions = {
  chief: "testchief001",
  leader: "testorch0001",
  worker: "testwork0001",
  review: "testrevw0001",
  archived: "testarch0001",
  empty: "testempt0001",
};

export const instructionTitles = {
  chief: "Chief",
  leader:
    "Release coordination for the public documentation, SDK examples, accessibility reviews and cross-team launch checklists",
  worker: "Check the sample app",
  archived: "Last quarter’s handbook migration",
  empty: "New project setup",
};

export const leaderScope = `orchestrator:${instructionSessions.leader}` as const;
export const leaderPath = `${instructionsPath}/orchestrator/${instructionSessions.leader}`;
export const emptyPath = `${instructionsPath}/orchestrator/${instructionSessions.empty}`;

export type InstructionFile = "AGENTS" | "CREW" | "NOTES";

export type InstructionScope = "global" | "chief" | `orchestrator:${string}`;

export const instructionFiles: InstructionFile[] = ["AGENTS", "CREW", "NOTES"];

export type FixtureRevision = {
  schemaVersion: 1;
  revisionId: string;
  parentRevision: string | null;
  actor: { kind: "owner" | "agent"; session?: string };
  reason: string;
  timestamp: number;
  restoredFrom?: string;
  text: string;
};

type Scope = {
  scope: InstructionScope;
  kind: "global" | "chief" | "orchestrator";
  id?: string;
  title: string;
  archived: boolean;
};

type EffectiveSection = {
  source: "mandatory" | "defaults" | "global" | "scope" | "crew" | "notes" | "repo";
  label: string;
  scope?: InstructionScope;
  file?: InstructionFile;
  revisionId?: string;
  text: string;
  editable: boolean;
  status: "included" | "absent" | "unavailable" | "excluded";
  reason?: string;
};

const scopeIndex: Scope[] = [
  { scope: "global", kind: "global", title: "Global", archived: false },
  {
    scope: "chief",
    kind: "chief",
    id: instructionSessions.chief,
    title: instructionTitles.chief,
    archived: false,
  },
  ...(["leader", "empty", "archived"] as const).map<Scope>((key) => ({
    scope: `orchestrator:${instructionSessions[key]}`,
    kind: "orchestrator",
    id: instructionSessions[key],
    title: instructionTitles[key],
    archived: key === "archived",
  })),
];

export const instructionAuth = {
  github: {
    connected: true,
    owner: "octocat",
    appSlug: "dolly-test",
    installUrl: "https://github.com/apps/dolly-test/installations/new",
    settingsUrl: "https://github.com/settings/apps/dolly-test",
    ingress: null,
    senders: ["octocat"],
  },
  ownerClaimed: true,
  user: { login: "octocat" },
};

const epochTime = Date.UTC(2026, 4, 18, 14, 30);

const sessionFields = {
  model: "gpt-6-sol",
  repository: "octocat/example-docs",
  updatedAt: epochTime,
  archived: false,
};

const fakeSessions: SavedSession[] = [
  ...scopeIndex.flatMap<SavedSession>(({ kind, id, title, archived }) =>
    id === undefined
      ? []
      : [
          {
            ...sessionFields,
            id,
            title,
            archived,
            orchestrator: kind === "orchestrator",
            chief: kind === "chief",
          },
        ],
  ),
  {
    ...sessionFields,
    id: instructionSessions.worker,
    title: instructionTitles.worker,
    parentId: instructionSessions.leader,
  },
];

const fakeReview: SavedSession = {
  ...sessionFields,
  id: instructionSessions.review,
  title: "Review the handbook refresh",
  automation: "review",
};

export const removedLine = "- Publish as soon as the draft is ready.";
export const addedLine = "- Wait for a second reviewer before publishing.";
const longLine = `- Check the release checklist before sending ${"sample-toolkits-with-a-public-documentation-handbook/".repeat(4)}the announcement.`;

const stableLines = Array.from(
  { length: 14 },
  (_, i) => `- Checklist item ${i + 1} stays unchanged.`,
);

const agentsText = (line: string) =>
  [
    "# Release coordination",
    "",
    "## Publishing",
    line,
    longLine,
    "",
    "## Checklist",
    ...stableLines,
  ].join("\n");

function revisions(
  entries: readonly { reason: string; text: string; agent?: boolean }[],
): FixtureRevision[] {
  return entries
    .map<FixtureRevision>(({ reason, text, agent }, index) => ({
      schemaVersion: 1,
      revisionId: `r${index + 1}`,
      parentRevision: index === 0 ? null : `r${index}`,
      actor: agent ? { kind: "agent", session: instructionSessions.leader } : { kind: "owner" },
      reason,
      timestamp: epochTime + index * 86_400_000,
      text,
    }))
    .reverse();
}

export const leaderHistory = {
  AGENTS: revisions([
    { reason: "Start the launch checklist", text: agentsText("- Publish after the weekly sync.") },
    { reason: "Try a lighter publishing checklist", text: agentsText(removedLine) },
    { reason: "Require a second reviewer", text: agentsText(addedLine) },
  ]),
  CREW: revisions([
    {
      reason: "Outline the worker handoff",
      text: "# Worker handoff\n\nSummarize which examples you checked.",
    },
    {
      reason: "Ask workers for screenshots",
      text: "# Worker handoff\n\nAttach a screenshot of each confirmed layout.",
    },
  ]),
  NOTES: revisions([
    {
      reason: "Record the initial handoff",
      text: "# Handoff\n\nThe sample app still needs a phone layout review.",
    },
    {
      reason: "Log the sample app result",
      text: "# Handoff\n\nThe sample app passed its phone layout review.",
      agent: true,
    },
  ]),
};

const documentKey = (scope: InstructionScope, file: InstructionFile) => `${scope}/${file}`;

const seeds = () =>
  new Map<string, FixtureRevision[]>([
    ...instructionFiles.map((file): [string, FixtureRevision[]] => [
      documentKey(leaderScope, file),
      [...leaderHistory[file]],
    ]),
    [
      "global/AGENTS",
      revisions([
        { reason: "Start shared guidance", text: "# Shared guidance\n\nUse public examples." },
        {
          reason: "Clarify which examples to use",
          text: "# Shared guidance\n\nUse example accounts in screenshots.\n\nShow markup as text: <strong>sample</strong>.",
        },
      ]),
    ],
    [
      "chief/AGENTS",
      revisions([
        {
          reason: "Set the escalation rule",
          text: "# Chief instructions\n\nEscalate decisions that need an owner.",
        },
      ]),
    ],
    [
      "chief/CREW",
      revisions([
        {
          reason: "Set the reporting rule",
          text: "# Chief crew\n\nReport findings with evidence.",
        },
      ]),
    ],
    [
      "chief/NOTES",
      revisions([
        {
          reason: "Record the next planning session",
          text: "# Planning\n\nThe next check-in is on Thursday.",
        },
      ]),
    ],
    [
      `orchestrator:${instructionSessions.archived}/AGENTS`,
      revisions([
        {
          reason: "Record the archived handoff",
          text: "# Archived handbook migration\n\nKeep the handoff for reference.",
        },
      ]),
    ],
  ]);

export const concurrentText =
  "# Release coordination\n\nA different tab changed the publish checklist.";

export const conflictDraft =
  "# Release coordination\n\nPropose publishing after the accessibility review.";

export const conflictMessage = "A newer revision was saved. Your draft is unchanged.";

export const effectiveReasons = {
  absent: "This target is a leader, not a worker of this scope.",
  unavailable: "The selected session has no repository checkout available.",
  excluded: "Instructions are not applied to GitHub review sessions.",
};

type FixtureJson =
  | typeof instructionAuth
  | SavedSession[]
  | { automations: [] }
  | { scopes: (Scope & { files: Record<string, { revisionId: string | null }> })[] }
  | { sections: EffectiveSection[] }
  | { epoch: number; status: ResetStatus; appliedAt?: number | null }
  | { head: FixtureRevision | null }
  | { revisions: Omit<FixtureRevision, "text">[]; next: string | null }
  | FixtureRevision
  | { error: string };

export type FixtureResponse = { status: number; json: FixtureJson };

const fixtureWrite = Schema.Struct({
  base: Schema.NullOr(Schema.String),
  reason: Schema.String,
  revision: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
});

const parseWrite = Schema.decodeUnknownOption(Schema.fromJsonString(fixtureWrite));
const reply = (json: FixtureJson, status = 200): FixtureResponse => ({ status, json });
const missing = () => reply({ error: "Not found" }, 404);
const maxBytes = (file: InstructionFile) => (file === "NOTES" ? 16_384 : 8_192);

type ResetStatus = "applied" | "pending";

export function createInstructionsFixture({
  empty = false,
  conflictOnWrite = false,
  resetFailure = false,
} = {}) {
  const documents = empty ? new Map<string, FixtureRevision[]>() : seeds();
  const scopes = empty ? scopeIndex.filter(({ kind }) => kind !== "orchestrator") : scopeIndex;

  const contexts = new Map<
    InstructionScope,
    { epoch: number; status: ResetStatus; appliedAt: number | null }
  >();

  let makeConflict = conflictOnWrite;

  const head = (scope: InstructionScope, file: InstructionFile) =>
    documents.get(documentKey(scope, file))?.[0] ?? null;

  const context = (scope: InstructionScope) =>
    contexts.get(scope) ?? { epoch: 0, status: "applied" as const, appliedAt: null };

  function append(
    scope: InstructionScope,
    file: InstructionFile,
    text: string,
    reason: string,
    restoredFrom?: string,
  ) {
    const key = documentKey(scope, file);
    const history = documents.get(key) ?? [];

    const revision: FixtureRevision = {
      schemaVersion: 1,
      revisionId: `r${history.length + 1}`,
      parentRevision: history[0]?.revisionId ?? null,
      actor: { kind: "owner" },
      reason,
      timestamp: epochTime + history.length * 86_400_000,
      text,
      restoredFrom,
    };

    documents.set(key, [revision, ...history]);

    return revision;
  }

  function applyReset(scope: InstructionScope) {
    const current = context(scope);
    contexts.set(scope, { epoch: current.epoch, status: "applied", appliedAt: epochTime });
  }

  function effective(session: string | null): EffectiveSection[] {
    const review = session === instructionSessions.review;
    const worker = session === instructionSessions.worker;
    const active = scopes.find((scope) => scope.id === session)?.scope;
    const selected = worker || review ? leaderScope : (active ?? "chief");

    const fromFile = (
      source: EffectiveSection["source"],
      label: string,
      scope: InstructionScope,
      file: InstructionFile,
    ): EffectiveSection => {
      const revision = head(scope, file);
      const base = { source, label, scope, file, text: "", editable: false };

      if (review) return { ...base, status: "excluded", reason: effectiveReasons.excluded };

      if (source === "crew" && !worker)
        return { ...base, status: "absent", reason: effectiveReasons.absent };

      if (!revision) return { ...base, status: "absent", reason: "No revision has been saved." };

      return {
        ...base,
        revisionId: revision.revisionId,
        text: revision.text,
        editable: true,
        status: "included",
      };
    };

    return [
      {
        source: "mandatory",
        label: "Mandatory",
        text: "Keep credentials out of public output.",
        editable: false,
        status: "included",
      },
      {
        source: "defaults",
        label: "Defaults",
        text: "Prefer the smallest change that meets the request.",
        editable: false,
        status: "included",
      },
      fromFile("global", "Global instructions", "global", "AGENTS"),
      fromFile("scope", "Scope instructions", selected, "AGENTS"),
      fromFile("crew", "Worker instructions", selected, "CREW"),
      fromFile("notes", "Working notes", selected, "NOTES"),
      {
        source: "repo",
        label: "Repository instructions",
        text: "",
        editable: false,
        status: "unavailable",
        reason: effectiveReasons.unavailable,
      },
    ];
  }

  function respond(method: string, input: string | URL, body?: string | null): FixtureResponse {
    const url = new URL(input, "http://fixture.local");
    const { pathname, searchParams } = url;

    if (method === "GET" && pathname === "/api/auth") return reply(instructionAuth);

    if (method === "GET" && pathname === "/api/sessions") {
      return reply(
        empty ? [] : searchParams.get("scope") === "reviews" ? [fakeReview] : fakeSessions,
      );
    }

    if (method === "GET" && pathname === "/api/automations") return reply({ automations: [] });

    if (method === "GET" && pathname === instructionsApi) {
      return reply({
        scopes: scopes.map((scope) => ({
          ...scope,
          files: Object.fromEntries(
            (scope.kind === "global" ? (["AGENTS"] as const) : instructionFiles).map((file) => [
              file,
              { revisionId: head(scope.scope, file)?.revisionId ?? null },
            ]),
          ),
        })),
      });
    }

    if (method === "GET" && pathname === `${instructionsApi}/effective`)
      return reply({ sections: effective(searchParams.get("session")) });

    if (!pathname.startsWith(`${instructionsApi}/`)) return missing();

    const [scopeKey, segment, action, revisionId] = pathname
      .slice(instructionsApi.length + 1)
      .split("/")
      .map(decodeURIComponent);

    const found = scopes.find(({ scope }) => scope === scopeKey);

    if (!found) return missing();
    const { scope } = found;

    if (scope !== "global" && segment === "context" && method === "GET")
      return reply(context(scope));

    if (scope !== "global" && segment === "reset" && method === "POST") {
      if (resetFailure) return reply({ error: "The context reset request failed." }, 503);
      const epoch = context(scope).epoch + 1;
      contexts.set(scope, { epoch, status: "pending", appliedAt: null });

      return reply({ epoch, status: "pending" });
    }

    const file = instructionFiles.find((file) => file === segment);

    if (!file || (scope === "global" && file !== "AGENTS")) return missing();
    const history = documents.get(documentKey(scope, file)) ?? [];

    if (method === "GET") {
      if (!action) return reply({ head: head(scope, file) });

      if (action !== "revisions") return missing();

      if (revisionId) {
        const revision = history.find((revision) => revision.revisionId === revisionId);

        return revision ? reply(revision) : missing();
      }

      const offset = Number(searchParams.get("cursor") ?? 0);
      const next = offset + 2;

      return reply({
        revisions: history
          .slice(offset, next)
          .map(
            ({
              schemaVersion,
              revisionId,
              parentRevision,
              actor,
              reason,
              timestamp,
              restoredFrom,
            }) => ({
              schemaVersion,
              revisionId,
              parentRevision,
              actor,
              reason,
              timestamp,
              restoredFrom,
            }),
          ),
        next: next < history.length ? String(next) : null,
      });
    }

    const restoring = method === "POST" && action === "restore";

    if (!(restoring || (method === "PUT" && !action))) return missing();

    if (makeConflict) {
      makeConflict = false;
      append(scope, file, concurrentText, "Update from a separate tab");
    }

    const parsed = parseWrite(body);

    if (Option.isNone(parsed)) return reply({ error: "Expected a JSON request body" }, 400);

    const { base, reason, revision, text } = parsed.value;
    const current = head(scope, file);

    if (base !== (current?.revisionId ?? null)) return reply({ head: current }, 409);

    if (!reason?.trim() || reason.length > 240)
      return reply({ error: "Enter a reason of 1–240 characters" }, 400);

    const source = restoring
      ? history.find(({ revisionId }) => revisionId === revision)
      : undefined;

    if (restoring && !source) return missing();
    const value = restoring ? source?.text : text;

    if (value === undefined) return reply({ error: "Enter text" }, 400);

    if (new TextEncoder().encode(value).byteLength > maxBytes(file))
      return reply({ error: "Text is too long" }, 413);

    return reply({ head: append(scope, file, value, reason, source?.revisionId) });
  }

  return { respond, head, append, context, applyReset };
}
