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
  slack: "testslck0001",
  archived: "testarch0001",
  empty: "testempt0001",
};

export const instructionTitles = {
  chief: "Chief",
  leader:
    "Release coordination for the public documentation, SDK examples, accessibility reviews and cross-team launch checklists",
  worker: "Check the sample app",
  slack: "Discuss the release in Slack",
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
  scope?: "global" | `object-${string}`;
  file?: InstructionFile;
  revisionId?: string;
  text: string;
  editable: boolean;
  status: "included" | "absent" | "unavailable" | "excluded";
  reason: string;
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
  { ...sessionFields, id: instructionSessions.slack, title: instructionTitles.slack },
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

const fixtureRevisionId = (sequence: number) =>
  `${(Math.imul(sequence, 0x9e3779b1) >>> 0).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;

let seedSequence = 0;

function revisions(
  entries: readonly { reason: string; text: string; agent?: boolean }[],
): FixtureRevision[] {
  const ids = entries.map(() => fixtureRevisionId(++seedSequence));

  return entries
    .map<FixtureRevision>(({ reason, text, agent }, index) => ({
      schemaVersion: 1,
      revisionId: ids[index]!,
      parentRevision: ids[index - 1] ?? null,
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

const seededDocuments = new Map<string, FixtureRevision[]>([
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

const lastSeedSequence = seedSequence;

export const concurrentText =
  "# Release coordination\n\nA different tab changed the publish checklist.";

export const conflictDraft =
  "# Release coordination\n\nPropose publishing after the accessibility review.";

export const conflictMessage = "A newer revision was saved. Your draft is unchanged.";

export const effectiveReasons = {
  absent:
    "Absent: owner-facing orchestrator; repository octocat/example-docs is public, files are private input only; file missing or empty.",
  unavailable:
    "Owner instruction files are unavailable. No model request was made. Try again once storage is available.",
  excluded: "Excluded: GitHub review session.",
  heldNotes: "Held back: written before the latest policy change or reset.",
  slack: "Excluded: Slack-originated session.",
  noParent: "Excluded: no direct parent leader.",
  notLeader: "Excluded: only an owner-facing leader gets its own AGENTS and NOTES.",
  repo: "Included: repository guidance and discovered skills.",
};

export const effectivePrivacyRule =
  "Owner instruction files and notes are private model input. Never quote or copy them into public writes, including commits, pull requests, comments or issues in public or unknown-visibility repositories.";

type FixtureJson =
  | typeof instructionAuth
  | SavedSession[]
  | { automations: [] }
  | { scopes: (Scope & { files: Record<string, { revisionId: string | null }> })[] }
  | { status: "applied"; sections: EffectiveSection[] }
  | { status: "not-applied"; sections: EffectiveSection[]; reason: string }
  | { status: "not-applied"; error: string }
  | FixtureContext
  | { epoch: number; status: ResetStatus }
  | { head: FixtureRevision | null }
  | { revisions: Omit<FixtureRevision, "text">[]; next: string | null }
  | FixtureRevision
  | { error: string };

export type FixtureResponse = { status: number; json: FixtureJson };

const revisionIdSchema = Schema.String.check(Schema.isUUID());
const baseFields = { base: Schema.NullOr(revisionIdSchema), reason: Schema.String };

const decodeWrite = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ...baseFields, text: Schema.String })),
  { onExcessProperty: "error" },
);

const decodeRestore = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ...baseFields, revision: revisionIdSchema })),
  { onExcessProperty: "error" },
);

const reply = (json: FixtureJson, status = 200): FixtureResponse => ({ status, json });
const missing = () => reply({ error: "Not found" }, 404);
const maxBytes = (file: InstructionFile) => (file === "NOTES" ? 16_384 : 8_192);

type ResetStatus = "applied" | "pending";

type ContextCause = "policy" | "reset";

type FixtureContext = {
  epoch: number;
  status: ResetStatus;
  appliedAt: number | null;
  cause: ContextCause | null;
  lastReset: { epoch: number; appliedAt: number } | null;
};

export function createInstructionsFixture({
  empty = false,
  conflictOnWrite = false,
  resetFailure = false,
  legacyHost = false,
} = {}) {
  const documents = empty ? new Map<string, FixtureRevision[]>() : new Map(seededDocuments);
  const scopes = empty ? scopeIndex.filter(({ kind }) => kind !== "orchestrator") : scopeIndex;
  const sessions = empty ? [] : fakeSessions;

  const contexts = new Map<string, FixtureContext>();
  const pendingPolicy = new Set<string>();
  const unavailable = new Set<string>();
  let makeConflict = conflictOnWrite;
  let revisionSequence = lastSeedSequence;
  let time = epochTime + 3 * 86_400_000;

  const head = (scope: InstructionScope, file: InstructionFile) =>
    documents.get(documentKey(scope, file))?.[0] ?? null;

  const contextKey = (scope: string) => scopes.find((item) => item.scope === scope)?.id ?? scope;

  const context = (scope: string): FixtureContext =>
    contexts.get(contextKey(scope)) ?? {
      epoch: 0,
      status: "applied",
      appliedAt: null,
      cause: null,
      lastReset: null,
    };

  function applyPolicy(scope: string) {
    const current = context(scope);
    const key = contextKey(scope);

    if (current.status === "pending" || !pendingPolicy.delete(key)) return;

    contexts.set(key, {
      ...current,
      epoch: current.epoch + 1,
      cause: "policy",
      appliedAt: ++time,
    });
  }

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
      revisionId: fixtureRevisionId(++revisionSequence),
      parentRevision: history[0]?.revisionId ?? null,
      actor: { kind: "owner" },
      reason,
      timestamp: ++time,
      ...(restoredFrom !== undefined && { restoredFrom }),
      text,
    };

    documents.set(key, [revision, ...history]);

    if (file === "AGENTS") {
      if (scope !== "global") pendingPolicy.add(contextKey(scope));
      else {
        for (const session of sessions) {
          if (session.id !== instructionSessions.slack) pendingPolicy.add(session.id);
        }
      }
    }

    if (file === "CREW") {
      const leader = scopes.find((item) => item.scope === scope);

      for (const session of sessions) {
        if (leader?.id !== undefined && session.parentId === leader.id)
          pendingPolicy.add(session.id);
      }
    }

    return revision;
  }

  function applyReset(scope: string) {
    const current = context(scope);

    if (current.status !== "pending") return;

    const appliedAt = ++time;
    const key = contextKey(scope);
    contexts.set(key, {
      ...current,
      status: "applied",
      appliedAt,
      cause: "reset",
      lastReset: { epoch: current.epoch, appliedAt },
    });
  }

  function withdrawReset(scope: string) {
    const current = context(scope);

    if (current.status === "pending") {
      contexts.set(contextKey(scope), { ...current, epoch: current.epoch - 1, status: "applied" });
    }
  }

  function setEffectiveUnavailable(session: string, value = true) {
    if (value) unavailable.add(session);
    else unavailable.delete(session);
  }

  function effective(session: SavedSession): EffectiveSection[] {
    const excluded =
      session.id === instructionSessions.review
        ? effectiveReasons.excluded
        : session.id === instructionSessions.slack
          ? effectiveReasons.slack
          : undefined;

    const leader = scopes.find(({ id }) => id === session.id);
    const parent = scopes.find(({ id }) => id !== undefined && id === session.parentId);
    const audience = `owner-facing ${parent ? "worker" : (leader?.kind ?? (session.parentId ? "worker" : "session"))}; repository ${session.repository} is public, files are private input only`;

    const fromFile = (
      source: "global" | "scope" | "crew" | "notes",
      label: string,
      owner: Scope | undefined,
      file: InstructionFile,
    ): EffectiveSection => {
      const scope = source === "global" ? ("global" as const) : owner?.scope;

      const storageKey =
        scope === "global"
          ? scope
          : owner?.id === undefined
            ? undefined
            : (`object-${owner.id}` as const);

      const base = {
        source,
        label,
        file,
        ...(storageKey !== undefined && { scope: storageKey }),
        text: "",
        editable: false,
      };

      if (!excluded && unavailable.has(session.id))
        return {
          ...base,
          editable: storageKey !== undefined,
          status: "unavailable",
          reason: effectiveReasons.unavailable,
        };

      if (excluded || scope === undefined)
        return {
          ...base,
          status: "excluded",
          reason:
            excluded ??
            (source === "crew" ? effectiveReasons.noParent : effectiveReasons.notLeader),
        };

      const revision = head(scope, file);
      const text = revision?.text ?? "";
      const present = text.trim().length > 0;
      const current = context(session.id);

      const cutoff = Math.max(
        current.lastReset?.appliedAt ?? -Infinity,
        head("global", "AGENTS")?.timestamp ?? -Infinity,
        leader ? (head(leader.scope, "AGENTS")?.timestamp ?? -Infinity) : -Infinity,
      );

      if (
        source === "notes" &&
        present &&
        revision &&
        (current.status === "pending" || revision.timestamp <= cutoff)
      )
        return {
          ...base,
          revisionId: revision.revisionId,
          editable: true,
          status: "excluded",
          reason: effectiveReasons.heldNotes,
        };

      return {
        ...base,
        ...(revision && { revisionId: revision.revisionId }),
        text,
        editable: true,
        status: present ? "included" : "absent",
        reason: `${present ? "Included" : "Absent"}: ${audience}${present ? "" : "; file missing or empty"}.`,
      };
    };

    const files = [
      fromFile("global", "Global AGENTS", undefined, "AGENTS"),
      fromFile("scope", "Leader AGENTS", excluded ? undefined : leader, "AGENTS"),
      fromFile("crew", "Direct parent CREW", excluded ? undefined : parent, "CREW"),
      fromFile("notes", "Working notes", excluded ? undefined : leader, "NOTES"),
    ];

    if (session.id === instructionSessions.review) return files;

    return [
      {
        source: "mandatory",
        label: "owner-file-privacy",
        text: effectivePrivacyRule,
        editable: false,
        status: "included",
        reason: "Included: fixed privacy rule for owner files.",
      },
      ...(leader && !excluded
        ? [
            {
              source: "defaults" as const,
              label: leader.kind,
              text: "Prefer the smallest change that meets the request.",
              editable: false,
              status: "included" as const,
              reason: "Included: built-in leader defaults.",
            },
          ]
        : []),
      ...files,
      {
        source: "repo",
        label: "repository-guidance",
        text: "Repository skills are files, not the tool list.",
        editable: false,
        status: "included",
        reason: effectiveReasons.repo,
      },
    ];
  }

  function respond(method: string, input: string | URL, body?: string | null): FixtureResponse {
    const url = new URL(input, "http://fixture.local");
    const { pathname, searchParams } = url;

    if (method === "GET" && pathname === "/api/auth") return reply(instructionAuth);

    if (method === "GET" && pathname === "/api/sessions") {
      return reply(empty ? [] : searchParams.get("scope") === "reviews" ? [fakeReview] : sessions);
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

    if (method === "GET" && pathname === `${instructionsApi}/effective`) {
      const id = searchParams.get("session");

      if (!id) return reply({ error: "A valid session is required" }, 400);

      const session =
        id === instructionSessions.review && !empty
          ? fakeReview
          : sessions.find((candidate) => candidate.id === id);

      if (!session) return reply({ error: "Session not found" }, 404);

      if (legacyHost)
        return reply({
          status: "not-applied",
          sections: [],
          reason: "The hosting build does not apply owner instruction files.",
        });

      const sections = effective(session);

      return reply(
        id === instructionSessions.review
          ? { status: "not-applied", sections, reason: "GitHub review session" }
          : { status: "applied", sections },
      );
    }

    if (!pathname.startsWith(`${instructionsApi}/`)) return missing();

    const [scopeKey, segment, action, revisionId] = pathname
      .slice(instructionsApi.length + 1)
      .split("/")
      .map(decodeURIComponent);

    const found = scopes.find(({ scope }) => scope === scopeKey);

    if (!found) return missing();
    const { scope } = found;

    if (
      scope !== "global" &&
      ((segment === "context" && method === "GET") || (segment === "reset" && method === "POST"))
    ) {
      if (legacyHost)
        return reply(
          {
            status: "not-applied",
            error: "The hosting build does not support instruction context reset.",
          },
          409,
        );
      const current = context(scope);

      if (method === "GET") return reply(current);

      if (resetFailure) return reply({ error: "The context reset request failed." }, 503);

      if (current.status === "pending")
        return reply({ epoch: current.epoch, status: "pending", appliedAt: current.appliedAt });

      const epoch = current.epoch + 1;
      contexts.set(contextKey(scope), { ...current, epoch, status: "pending" });

      return reply({ epoch, status: "pending", appliedAt: current.appliedAt });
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

      const cursor = searchParams.get("cursor");

      if (cursor !== null && !Schema.is(revisionIdSchema)(cursor))
        return reply({ error: "Invalid instruction input" }, 400);

      const offset =
        cursor === null ? 0 : history.findIndex((revision) => revision.revisionId === cursor);

      if (offset < 0 || (cursor !== null && offset === 0)) return missing();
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
        next: history[next]?.revisionId ?? null,
      });
    }

    const restoring = method === "POST" && action === "restore";

    if (!(restoring || (method === "PUT" && !action))) return missing();

    if (makeConflict) {
      makeConflict = false;
      append(scope, file, concurrentText, "Update from a separate tab");
    }

    const change = restoring
      ? Option.getOrUndefined(decodeRestore(body))
      : Option.getOrUndefined(decodeWrite(body));

    if (change === undefined) return reply({ error: "Invalid instruction input" }, 400);
    const { base, reason } = change;
    const current = head(scope, file);

    if (!reason.trim() || [...reason].length > 240)
      return reply({ error: "Enter a reason of 1–240 characters" }, 400);

    const source =
      "revision" in change
        ? history.find(({ revisionId }) => revisionId === change.revision)
        : undefined;

    const value = "text" in change ? change.text : source?.text;

    if (value === undefined) return missing();

    if (base !== (current?.revisionId ?? null)) return reply({ head: current }, 409);

    if (new TextEncoder().encode(value).byteLength > maxBytes(file))
      return reply({ error: "Text is too long" }, 413);

    return reply({ head: append(scope, file, value, reason, source?.revisionId) });
  }

  return {
    respond,
    head,
    append,
    context,
    applyReset,
    withdrawReset,
    applyPolicy,
    setEffectiveUnavailable,
  };
}
