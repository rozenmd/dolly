import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SavedSession } from "../../../src/session-contracts";
import { request, RequestError } from "./api";

export const instructionFiles = ["AGENTS", "CREW", "NOTES"] as const;

export type InstructionFile = (typeof instructionFiles)[number];

export type InstructionPanel = "agents" | "crew" | "notes" | "effective" | "history";

const panelSearch = Schema.Struct({
  revision: Schema.optional(Schema.String),
  panel: Schema.Literals(["agents", "crew", "notes", "effective", "history"]),
});

export const instructionSearch = Schema.decodeUnknownSync(
  panelSearch.pipe(Schema.catchDecoding(() => Effect.succeed(Option.some({ panel: "agents" })))),
);

export const filePanels = { AGENTS: "agents", CREW: "crew", NOTES: "notes" } as const;
export const instructionLimits = { AGENTS: 8192, CREW: 8192, NOTES: 16384 };
export const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export const reasonLength = (reason: string) => [...reason.trim()].length;

export const validReason = (reason: string) => {
  const length = reasonLength(reason);

  return length >= 1 && length <= 240;
};

const nullableString = Schema.NullOr(Schema.String);
const dateValue = Schema.Union([Schema.String, Schema.Number]);
const filePointer = Schema.optional(Schema.Struct({ revisionId: nullableString }));
const scopeKind = Schema.Literals(["global", "chief", "orchestrator"]);

const scope = Schema.Struct({
  scope: Schema.String,
  kind: scopeKind,
  id: Schema.optional(Schema.String),
  title: Schema.String,
  archived: Schema.Boolean,
  files: Schema.Struct({ AGENTS: filePointer, CREW: filePointer, NOTES: filePointer }),
});

const revisionFields = {
  schemaVersion: Schema.Literal(1),
  revisionId: Schema.String,
  parentRevision: nullableString,
  actor: Schema.Struct({
    kind: Schema.Literals(["owner", "agent"]),
    session: Schema.optional(Schema.String),
  }),
  reason: Schema.String,
  timestamp: dateValue,
  restoredFrom: Schema.optional(Schema.String),
};

const revision = Schema.Struct({ ...revisionFields, text: Schema.String });
const revisionSummary = Schema.Struct(revisionFields);
const head = Schema.Struct({ head: Schema.NullOr(revision) });

const revisionPage = Schema.Struct({
  revisions: Schema.Array(revisionSummary),
  next: Schema.optional(nullableString),
});

const effectiveSection = Schema.Struct({
  source: Schema.Literals(["mandatory", "defaults", "global", "scope", "crew", "notes", "repo"]),
  label: Schema.String,
  scope: Schema.optional(Schema.String),
  file: Schema.optional(Schema.String),
  revisionId: Schema.optional(nullableString),
  text: Schema.String,
  editable: Schema.Boolean,
  status: Schema.Literals(["included", "absent", "unavailable", "excluded"]),
  reason: Schema.optional(Schema.String),
});

const contextFields = {
  epoch: Schema.Number,
  status: Schema.Literals(["applied", "pending"]),
};

const context = Schema.Struct({
  ...contextFields,
  appliedAt: Schema.NullOr(Schema.Number),
  cause: Schema.NullOr(Schema.Literals(["reset", "policy"])),
  lastReset: Schema.NullOr(Schema.Struct({ epoch: Schema.Number, appliedAt: Schema.Number })),
});

export type InstructionScope = typeof scope.Type;

export type Revision = typeof revision.Type;

export type RevisionSummary = typeof revisionSummary.Type;

export type RevisionPage = typeof revisionPage.Type;

export type EffectiveSection = typeof effectiveSection.Type;

export function heldNotesRevision(section: EffectiveSection) {
  return section.source === "notes" && section.status === "excluded" && section.editable
    ? (section.revisionId ?? undefined)
    : undefined;
}

export type InstructionContext = typeof context.Type;

type Change = { base: string | null; reason: string } & ({ text: string } | { revision: string });

const path = "/instructions";
const requestDeadline = () => AbortSignal.timeout(15_000);
const scopePath = (scope: string) => `${path}/${encodeURIComponent(scope)}`;
const filePath = (scope: string, file: InstructionFile) => `${scopePath(scope)}/${file}`;

export function orchestratorScope(id: string) {
  return `orchestrator:${id}`;
}

export function scopeSessionId(item: InstructionScope) {
  return item.id || (item.kind === "orchestrator" ? item.scope.slice("orchestrator:".length) : "");
}

export function groupScopes(items: readonly InstructionScope[]) {
  const global = items.find((item) => item.scope === "global");
  const chief = items.find((item) => item.scope === "chief");
  const orchestrators = items.filter((item) => item.kind === "orchestrator" && !item.archived);
  const archived = items.filter((item) => item.kind === "orchestrator" && item.archived);

  return { global, chief, orchestrators, archived };
}

export function availableFiles(item: InstructionScope) {
  return instructionFiles.filter(
    (file) => item.files[file] !== undefined && (item.kind !== "global" || file === "AGENTS"),
  );
}

export function instructionTargets(
  item: InstructionScope,
  sessions: readonly SavedSession[],
  reviews: readonly SavedSession[],
) {
  const chief = sessions.find((session) => session.chief);
  const id = scopeSessionId(item) || chief?.id;
  const targets: { id: string; label: string }[] = [];

  if (item.kind === "global") {
    if (chief) targets.push({ id: chief.id, label: `Chief · ${chief.title}` });

    for (const session of sessions) {
      if (session.orchestrator && !session.chief && !session.archived) {
        targets.push({ id: session.id, label: `Orchestrator · ${session.title}` });
      }
    }
  } else if (id) {
    targets.push({ id, label: `This leader · ${item.title}` });

    for (const session of sessions) {
      if (session.parentId === id)
        targets.push({ id: session.id, label: `Worker · ${session.title}` });
    }
  }

  const review = reviews.find((session) => session.automation === "review") ?? reviews[0];

  if (review) targets.push({ id: review.id, label: "GitHub review session" });

  return targets;
}

export function revisionAuthor(item: RevisionSummary) {
  if (item.actor.kind === "owner") return "Edited by owner";

  return item.actor.session ? `Edited by agent · ${item.actor.session}` : "Edited by agent";
}

export function revisionDate(timestamp: string | number) {
  const date = new Date(timestamp);

  return Number.isNaN(date.getTime()) ? String(timestamp) : date.toLocaleString();
}

export async function readInstructionScopes(signal: AbortSignal) {
  const response = Schema.fromJsonString(Schema.Struct({ scopes: Schema.Array(scope) }));

  return Schema.decodeUnknownSync(response)(
    await request(path, undefined, signal, "GET", "no-store"),
  ).scopes;
}

export async function readInstructionHead(
  scope: string,
  file: InstructionFile,
  signal?: AbortSignal,
) {
  const text = await request(
    filePath(scope, file),
    undefined,
    signal ?? requestDeadline(),
    "GET",
    "no-store",
  );

  return Schema.decodeUnknownSync(Schema.fromJsonString(head))(text).head;
}

export async function writeInstruction(scope: string, file: InstructionFile, change: Change) {
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(head));
  const restore = "revision" in change;

  try {
    const text = await request(
      `${filePath(scope, file)}${restore ? "/restore" : ""}`,
      change,
      requestDeadline(),
      restore ? "POST" : "PUT",
    );

    return { conflict: false, head: decode(text).head } as const;
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 409) throw error;

    return { conflict: true, head: decode(error.responseText ?? "").head } as const;
  }
}

export async function readInstructionHistory(
  scope: string,
  file: InstructionFile,
  cursor: string | undefined,
  signal: AbortSignal,
) {
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";

  const text = await request(
    `${filePath(scope, file)}/revisions${query}`,
    undefined,
    signal,
    "GET",
    "no-store",
  );

  return Schema.decodeUnknownSync(Schema.fromJsonString(revisionPage))(text);
}

export async function readInstructionRevision(
  scope: string,
  file: InstructionFile,
  id: string,
  signal: AbortSignal,
) {
  const text = await request(
    `${filePath(scope, file)}/revisions/${encodeURIComponent(id)}`,
    undefined,
    signal,
  );

  const item = Schema.decodeUnknownSync(Schema.fromJsonString(revision))(text);

  if (item.revisionId !== id) throw new Error("The API returned a different revision.");

  return item;
}

export async function readEffectiveInstructions(id: string, signal: AbortSignal) {
  const text = await request(
    `${path}/effective?${new URLSearchParams({ session: id })}`,
    undefined,
    signal,
    "GET",
    "no-store",
  );

  const response = Schema.Struct({
    sections: Schema.Array(effectiveSection),
    status: Schema.optional(Schema.Literals(["applied", "not-applied"])),
    reason: Schema.optional(Schema.String),
  });

  return Schema.decodeUnknownSync(Schema.fromJsonString(response))(text);
}

export async function readInstructionContext(scope: string, signal: AbortSignal) {
  const text = await request(`${scopePath(scope)}/context`, undefined, signal, "GET", "no-store");

  return Schema.decodeUnknownSync(Schema.fromJsonString(context))(text);
}

export async function resetInstructionContext(scope: string) {
  const text = await request(`${scopePath(scope)}/reset`, undefined, undefined, "POST");

  return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct(contextFields)))(text);
}
