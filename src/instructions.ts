import { isNumber, isString } from "effect/Predicate";
import * as Schema from "effect/Schema";
import { redactText } from "./diagnostics";
import { isLocalConversationId, parsePublicId } from "./session-id";
import {
  isTransientStorageReadError,
  retryStorageRead,
  withStorageReadBudget,
  type StorageReadBudget,
} from "./storage-read-retry";

export const InstructionFile = Schema.Literals(["AGENTS", "CREW", "NOTES"]);

export type InstructionFile = typeof InstructionFile.Type;

export type InstructionScopeKey = "global" | `local-${string}` | `object-${string}`;

export const GLOBAL_SCOPE_KEY = "global";

export const scopeKeyForLocal = (id: number | string): InstructionScopeKey => `local-${id}`;

export const scopeKeyForObject = (id: string): InstructionScopeKey => `object-${id}`;

export function scopeKeyForAddress(address: string): InstructionScopeKey | undefined {
  if (isLocalConversationId(address)) return scopeKeyForLocal(address);

  const id = parsePublicId(address);

  return id === undefined ? undefined : scopeKeyForObject(id);
}

export const InstructionScope = Schema.String.check(
  Schema.makeFilter((scope) =>
    scope === "global" ||
    scope === "chief" ||
    (scope.startsWith("orchestrator:") && parsePublicId(scope.slice("orchestrator:".length)))
      ? undefined
      : "Expected global, chief or orchestrator:<publicId>",
  ),
);

export type InstructionLeader = {
  scope: string;
  kind: "chief" | "orchestrator";
  id: string;
  title: string;
  archived: boolean;
  scopeKey: InstructionScopeKey;
};

export const InstructionRevisionId = Schema.String.check(Schema.isUUID());

export const InstructionReason = Schema.String.check(
  Schema.makeFilter((reason) => {
    const length = [...reason].length;

    return length >= 1 && length <= 240 ? undefined : "Expected 1 to 240 characters";
  }),
);

export const InstructionActor = Schema.Struct({
  kind: Schema.Literals(["owner", "agent"]),
  session: Schema.optional(Schema.String),
});

export const RevisionSummary = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  revisionId: InstructionRevisionId,
  parentRevision: Schema.NullOr(InstructionRevisionId),
  actor: InstructionActor,
  reason: InstructionReason,
  timestamp: Schema.Number,
  restoredFrom: Schema.optional(InstructionRevisionId),
});

export const Revision = Schema.Struct({ ...RevisionSummary.fields, text: Schema.String });

export type Revision = typeof Revision.Type;

export const InstructionHead = Schema.Struct({ head: Schema.NullOr(Revision) });

export const InstructionRevisions = Schema.Struct({
  revisions: Schema.Array(RevisionSummary),
  next: Schema.NullOr(InstructionRevisionId),
});

const RevisionPointer = Schema.Struct({ revisionId: Schema.NullOr(InstructionRevisionId) });

export const InstructionDirectory = Schema.Struct({
  scopes: Schema.Array(
    Schema.Struct({
      scope: InstructionScope,
      kind: Schema.Literals(["global", "chief", "orchestrator"]),
      id: Schema.optional(Schema.String),
      title: Schema.String,
      archived: Schema.Boolean,
      files: Schema.Struct({
        AGENTS: Schema.optional(RevisionPointer),
        CREW: Schema.optional(RevisionPointer),
        NOTES: Schema.optional(RevisionPointer),
      }),
    }),
  ),
});

export const WriteInstruction = Schema.Struct({
  base: Schema.NullOr(InstructionRevisionId),
  reason: InstructionReason,
  text: Schema.String,
});

export const RestoreInstruction = Schema.Struct({
  base: WriteInstruction.fields.base,
  reason: InstructionReason,
  revision: InstructionRevisionId,
});

const parseRevision = Schema.decodeUnknownSync(Schema.fromJsonString(Revision), {
  onExcessProperty: "error",
});

export const filesForScopeKey = (scopeKey: InstructionScopeKey): readonly InstructionFile[] =>
  scopeKey === GLOBAL_SCOPE_KEY ? ["AGENTS"] : InstructionFile.literals;

export const headMapKey = (scopeKey: InstructionScopeKey, file: InstructionFile) =>
  `${scopeKey}/${file}`;

const headKey = (scopeKey: InstructionScopeKey, file: InstructionFile) =>
  `v1/${headMapKey(scopeKey, file)}/head`;

const revisionKey = (scopeKey: InstructionScopeKey, file: InstructionFile, id: string) =>
  `v1/${headMapKey(scopeKey, file)}/rev/${id}`;

export const textLimit = (file: InstructionFile) => (file === "NOTES" ? 16_384 : 8_192);

export const INSTRUCTION_CACHE_TTL_MS = 30_000;

const CACHE_LIMIT = 256;

const HISTORY_PAGE_SIZE = 20;

const unavailable = { kind: "unavailable" } as const;

const notFound = { kind: "not-found" } as const;

export type InstructionUnavailable = typeof unavailable;

type HeadReadFailure = "storage_transient_exhausted" | "storage_read_error";

type InstructionReadAttempt = {
  name?: string;
  message?: string;
  status?: number;
  code?: number | "ETIMEDOUT" | "ECONNRESET";
};

export type InstructionReadDiagnostics = {
  attempts: readonly InstructionReadAttempt[];
  attemptCount: number;
  elapsedMs: number;
};

const instructionStorageKey = /v1\/[\w-]+\/(?:AGENTS|CREW|NOTES)\/(?:head[\w-]*|rev\/[\w-]+)/gi;

const instructionErrorName = /^[A-Za-z][A-Za-z0-9_]{0,63}(?![\s\S])/;

function decodeReadErrorMessage(text: string) {
  let decoded = text;

  for (let round = 0; round < 3; round++) {
    const next = decoded.replace(/(?:%[\da-f]{2})+/gi, (escapes) => {
      try {
        return decodeURIComponent(escapes);
      } catch {
        return escapes;
      }
    });

    if (next === decoded) break;
    decoded = next;
  }

  return decoded;
}

function redactReadErrorMessage(text: string) {
  const decoded = decodeReadErrorMessage(text);

  if (/%[\da-f]{2}/i.test(decoded)) return "[redacted encoded text]";

  const safe = decoded
    .replace(/[[{][\s\S]*/, "[redacted payload]")
    .replaceAll("\\/", "/")
    .replace(instructionStorageKey, "[redacted instruction key]")
    .replace(
      /(?<![\w.-])[\w.-]*id\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;|)]+)/gi,
      "[redacted id]",
    )
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "[redacted id]")
    .replace(/\b(?:session|local|object)-[\w-]+/gi, "[redacted id]")
    .replace(/[\w-]{12,}/g, (token) =>
      /[a-z]/i.test(token) && /\d/.test(token) ? "[redacted id]" : token,
    );

  return redactText(safe).slice(0, 200);
}

function readErrorField(
  error: Error,
  key: "name" | "message" | "status" | "code",
): string | number | undefined {
  let owner: object | null = error;

  for (let depth = 0; owner !== null && depth < 8; depth++) {
    const field = Object.getOwnPropertyDescriptor(owner, key);

    if (field !== undefined) {
      const value: unknown = field.value;

      return isString(value) || isNumber(value) ? value : undefined;
    }

    owner = Reflect.getPrototypeOf(owner);
  }

  return undefined;
}

function readAttempt(error: Error): InstructionReadAttempt {
  const name = readErrorField(error, "name");
  const message = readErrorField(error, "message");
  const status = readErrorField(error, "status");
  const code = readErrorField(error, "code");

  return {
    name: isString(name) && instructionErrorName.test(name) ? name : "Other",
    ...(isString(message) && { message: redactReadErrorMessage(message) }),
    ...(isNumber(status) && Number.isFinite(status) && { status }),
    ...((code === "ETIMEDOUT" ||
      code === "ECONNRESET" ||
      (isNumber(code) && Number.isSafeInteger(code))) && { code }),
  };
}

function summarizeRead(
  failures: unknown[],
  attemptCount: number,
  elapsedMs: number,
): InstructionReadDiagnostics {
  return {
    attempts: failures.map((failure) => {
      try {
        return failure instanceof Error ? readAttempt(failure) : { name: "NonError" };
      } catch {
        return { name: "Other" };
      }
    }),
    attemptCount,
    elapsedMs,
  };
}

class InstructionHeadReadError extends Error {
  constructor(
    readonly reason: HeadReadFailure,
    readonly storageRead: InstructionReadDiagnostics,
  ) {
    super(reason);
  }
}

type InstructionStorage = { INSTRUCTIONS: Pick<R2Bucket, "get" | "put"> };

type StoredHead = { revision: Revision; etag: string } | null;

async function readObject(object: R2ObjectBody, revisionId?: string) {
  const revision = parseRevision(await object.text());

  if (revisionId !== undefined && revision.revisionId !== revisionId)
    throw new Error("Instruction revision does not match its key");

  return revision;
}

async function getHead(env: InstructionStorage, key: string): Promise<StoredHead> {
  const object = await env.INSTRUCTIONS.get(key);

  return object === null ? null : { revision: await readObject(object), etag: object.etag };
}

async function getArchived(
  env: InstructionStorage,
  scopeKey: InstructionScopeKey,
  file: InstructionFile,
  id: string,
) {
  const object = await env.INSTRUCTIONS.get(revisionKey(scopeKey, file, id));

  return object === null ? null : readObject(object, id);
}

type CacheEntry = { expires: number; head?: StoredHead };

const caches = new WeakMap<InstructionStorage["INSTRUCTIONS"], Map<string, CacheEntry>>();

async function revalidate(
  env: InstructionStorage,
  key: string,
  held: StoredHead | undefined,
  budget: StorageReadBudget,
) {
  const get = (): Promise<R2Object | R2ObjectBody | null> =>
    held
      ? env.INSTRUCTIONS.get(key, { onlyIf: { etagDoesNotMatch: held.etag } })
      : env.INSTRUCTIONS.get(key);

  const failures: unknown[] = [];
  const began = performance.now();

  const loaded = await retryStorageRead(
    async () => {
      const object = await get();

      if (object === null) return null;
      budget.signal.throwIfAborted();

      return { etag: object.etag, text: "body" in object ? await object.text() : undefined };
    },
    budget,
    failures,
  ).catch((error) => {
    const elapsedMs = performance.now() - began;

    const reason =
      error instanceof Error && isTransientStorageReadError(error)
        ? "storage_transient_exhausted"
        : "storage_read_error";

    throw new InstructionHeadReadError(reason, summarizeRead(failures, failures.length, elapsedMs));
  });

  let head: StoredHead;

  if (loaded === null) head = null;
  else if (loaded.text !== undefined)
    head = { revision: parseRevision(loaded.text), etag: loaded.etag };
  else if (held && loaded.etag === held.etag) head = held;
  else throw new Error("Instruction ETag changed without a body");

  if (failures.length > 0 && !budget.signal.aborted) {
    try {
      const elapsedMs = performance.now() - began;
      const storageRead = summarizeRead(failures, failures.length + 1, elapsedMs);
      console.warn(JSON.stringify({ event: "instruction_read_recovered", storageRead }));
    } catch {}
  }

  return head;
}

async function cachedHead(
  env: InstructionStorage,
  key: string,
  fresh: boolean,
  budget: StorageReadBudget,
) {
  let cache = caches.get(env.INSTRUCTIONS);

  if (!cache) {
    cache = new Map();
    caches.set(env.INSTRUCTIONS, cache);
  }

  const held = cache.get(key);
  const now = Date.now();
  cache.delete(key);

  if (!fresh && held && held.head !== undefined && held.expires > now) {
    cache.set(key, held);

    return held.head;
  }

  const entry: CacheEntry = { expires: now + INSTRUCTION_CACHE_TTL_MS };

  cache.set(key, entry);

  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;

    if (oldest !== undefined) cache.delete(oldest);
  }

  try {
    const head = await revalidate(env, key, held?.head, budget);

    entry.head = head;

    return head;
  } catch (error) {
    if (cache.get(key) === entry) cache.delete(key);
    throw error;
  }
}

export async function readHeads(
  env: InstructionStorage,
  scopeKeys: Iterable<InstructionScopeKey>,
  options?: {
    fresh: boolean;
    files: ReadonlyMap<InstructionScopeKey, ReadonlySet<InstructionFile>>;
    signal?: AbortSignal;
  },
): Promise<
  | Map<string, Revision | null>
  | (InstructionUnavailable & {
      reason?: HeadReadFailure;
      storageRead?: InstructionReadDiagnostics;
    })
> {
  return withStorageReadBudget(async (budget) => {
    const heads = new Map<string, Revision | null>();

    try {
      for (const scopeKey of new Set(scopeKeys)) {
        const files = options?.files.get(scopeKey) ?? filesForScopeKey(scopeKey);

        await Promise.all(
          [...files].map(async (file) => {
            const head = await cachedHead(
              env,
              headKey(scopeKey, file),
              options?.fresh ?? false,
              budget,
            );

            heads.set(headMapKey(scopeKey, file), head?.revision ?? null);
          }),
        );
      }

      options?.signal?.throwIfAborted();

      return heads;
    } catch (error) {
      options?.signal?.throwIfAborted();

      return error instanceof InstructionHeadReadError
        ? { ...unavailable, reason: error.reason, storageRead: error.storageRead }
        : unavailable;
    }
  }, options?.signal);
}

export async function readFile(
  env: InstructionStorage,
  scopeKey: InstructionScopeKey,
  file: InstructionFile,
) {
  if (!filesForScopeKey(scopeKey).includes(file)) return notFound;

  try {
    const head = await getHead(env, headKey(scopeKey, file));

    return { kind: "ok", head: head?.revision ?? null } as const;
  } catch {
    return unavailable;
  }
}

export type InstructionWrite = typeof WriteInstruction.Type & {
  revisionId?: string;
  actor: typeof InstructionActor.Type;
};

type InstructionRestore = typeof RestoreInstruction.Type & { actor: typeof InstructionActor.Type };

async function commitFile(
  env: InstructionStorage,
  scopeKey: InstructionScopeKey,
  file: InstructionFile,
  input: InstructionWrite | InstructionRestore,
) {
  if (!filesForScopeKey(scopeKey).includes(file)) return notFound;

  if (
    !Schema.is(WriteInstruction.fields.base)(input.base) ||
    !Schema.is(InstructionReason)(input.reason) ||
    !Schema.is(InstructionActor)(input.actor)
  )
    return { kind: "invalid" } as const;

  if ("text" in input && new TextEncoder().encode(input.text).byteLength > textLimit(file))
    return { kind: "too-large" } as const;

  const key = headKey(scopeKey, file);

  try {
    const current = await getHead(env, key);
    const parentRevision = current?.revision.revisionId ?? null;

    if (parentRevision !== input.base)
      return { kind: "conflict", head: current?.revision ?? null } as const;

    const common = {
      schemaVersion: 1,
      revisionId: ("text" in input && input.revisionId) || crypto.randomUUID(),
      parentRevision,
      actor: input.actor,
      reason: input.reason,
      timestamp: Date.now(),
    } as const;

    let head: Revision;

    if ("revision" in input) {
      if (!Schema.is(InstructionRevisionId)(input.revision)) return { kind: "invalid" } as const;

      const restored =
        current?.revision.revisionId === input.revision
          ? current.revision
          : await getArchived(env, scopeKey, file, input.revision);

      if (!restored) return notFound;

      head = { ...common, text: restored.text, restoredFrom: restored.revisionId };
    } else head = { ...common, text: input.text };

    if (current)
      await env.INSTRUCTIONS.put(
        revisionKey(scopeKey, file, current.revision.revisionId),
        JSON.stringify(current.revision),
        { onlyIf: { etagDoesNotMatch: "*" } },
      );

    const stored = await env.INSTRUCTIONS.put(key, JSON.stringify(head), {
      onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: "*" },
    });

    caches.get(env.INSTRUCTIONS)?.delete(key);

    if (stored !== null) return { kind: "ok", head } as const;

    const actual = await getHead(env, key);

    return { kind: "conflict", head: actual?.revision ?? null } as const;
  } catch {
    return unavailable;
  }
}

export function writeFile(
  env: InstructionStorage,
  scopeKey: InstructionScopeKey,
  file: InstructionFile,
  input: InstructionWrite,
) {
  return commitFile(env, scopeKey, file, input);
}

export function restoreFile(
  env: InstructionStorage,
  scopeKey: InstructionScopeKey,
  file: InstructionFile,
  input: InstructionRestore,
) {
  return commitFile(env, scopeKey, file, input);
}

export async function readRevision(
  env: InstructionStorage,
  scopeKey: InstructionScopeKey,
  file: InstructionFile,
  revisionId: string,
) {
  if (!filesForScopeKey(scopeKey).includes(file)) return notFound;

  try {
    const head = await getHead(env, headKey(scopeKey, file));

    const revision =
      head?.revision.revisionId === revisionId
        ? head.revision
        : await getArchived(env, scopeKey, file, revisionId);

    return revision === null ? notFound : ({ kind: "ok", revision } as const);
  } catch {
    return unavailable;
  }
}

export async function revisionPage(
  env: InstructionStorage,
  scopeKey: InstructionScopeKey,
  file: InstructionFile,
  cursor: string | undefined,
) {
  if (!filesForScopeKey(scopeKey).includes(file)) return notFound;

  try {
    const revisions: (typeof RevisionSummary.Type)[] = [];

    let revision =
      cursor === undefined
        ? ((await getHead(env, headKey(scopeKey, file)))?.revision ?? null)
        : await getArchived(env, scopeKey, file, cursor);

    if (cursor !== undefined && revision === null) return notFound;

    while (revision) {
      const { text: _, ...summary } = revision;
      revisions.push(summary);

      const next = revision.parentRevision;

      if (next === null || revisions.length === HISTORY_PAGE_SIZE)
        return { kind: "ok", revisions, next } as const;

      revision = await getArchived(env, scopeKey, file, next);

      if (!revision) return unavailable;
    }

    return { kind: "ok", revisions, next: null } as const;
  } catch {
    return unavailable;
  }
}
