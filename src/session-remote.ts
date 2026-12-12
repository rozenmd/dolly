import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type { ChildCheckout } from "./child-report";
import type { ChildStart } from "./coordination";
import { branchFor, type WorkspaceConfig, type WorkspaceState } from "./workspace";
import { isLocalConversationId, parsePublicId } from "./session-id";

/**
 * Spawning a child into its own Durable Object (behind a stored setting that is off by default).
 *
 * Today every session lives in one object, `owner`, and a spawned child is a conversation in it:
 * `Coordination.spawn` creates the conversation, writes its workspace and its first message, and
 * records it in the parent's children registry by its conversation id, which in `owner` is also the
 * session's public id. With the setting on, the child is adopted by `session-<public id>` instead
 * (session-home.ts), and `owner` only records the child in the parent's registry by that public id.
 *
 * `Coordination` talks to the other object through `RemoteSessions`, implemented by the agent
 * object: it mints the public id, records the session's home, adopts the conversation there,
 * writes the child's workspace and config, and delivers the first prompt. Nothing in this module
 * makes a request; it is the contract between the two halves.
 */

/** A child that runs in its own session object: the only name it has outside that object. */
export type RemoteChild = { publicId: string };

/** The most parent session ids a stored allowlist may name. */
export const SESSION_OBJECT_PARENTS_MAX = 20;

/** The key `settings:session-objects` is stored under. */
export const SESSION_OBJECTS_KEY = "settings:session-objects";

/**
 * One parent id as a PUT sends it: trimmed, non-empty, shaped like a session id, and stored in the
 * canonical form its alias has (a UUID's lower-case form; a decimal id has none to change).
 *
 * A parent may be named by a public session id (a NanoID or a legacy UUID) or by the decimal
 * conversation id a locally spawned session is addressed by: `src/session-id.ts` is the one
 * definition of those forms, so this is that test rather than a second copy of it.
 */
const ParentId = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.makeFilter((id) => parsePublicId(id) !== undefined || isLocalConversationId(id)),
).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((id: string) => id.toLowerCase()),
    encode: SchemaGetter.transform((id: string) => id),
  }),
);

/** The allowlist a stored value and a PUT body both carry. */
const Parents = Schema.optional(
  Schema.Array(ParentId).check(Schema.isMaxLength(SESSION_OBJECT_PARENTS_MAX)),
);

/**
 * How the stored value carries a kind switch: whatever a build wrote. It is read with `=== true`
 * (see `storedSessionObjects`), so a value of the wrong type — a string, a number, anything but
 * true — means that switch is off and never makes the rest of the setting (workers included) read
 * as off. A stored value is only read, never validated for a write by this schema.
 */
const StoredKindSwitch = Schema.optional(Schema.Unknown);

/** The same field in a PUT body: a boolean and nothing else, so `web: "yes"` is a 400. */
const PutKindSwitch = Schema.optional(Schema.Boolean);

/**
 * The value `settings:session-objects` stores. `web`, `orchestrator`, `chief`, `automation` and
 * `github` are the per-kind switches (`SessionObjectSwitchKind`): independent of `enabled`, which
 * stays the worker switch.
 */
const StoredSessionObjectsSetting = Schema.Struct({
  enabled: Schema.Boolean,
  parents: Parents,
  web: StoredKindSwitch,
  orchestrator: StoredKindSwitch,
  chief: StoredKindSwitch,
  automation: StoredKindSwitch,
  github: StoredKindSwitch,
});

/**
 * The PUT body: the stored value's shape, with canonical, validated parent ids and a boolean in
 * each kind switch. Stricter than the stored value on purpose: a typo is refused, not stored.
 */
export const SessionObjectsSettingBody = Schema.Struct({
  enabled: Schema.Boolean,
  parents: Parents,
  web: PutKindSwitch,
  orchestrator: PutKindSwitch,
  chief: PutKindSwitch,
  automation: PutKindSwitch,
  github: PutKindSwitch,
});

/**
 * Canonicalise and validate allowlist entries the way the PUT does: trimmed, lower-case UUIDs,
 * decimal ids without leading zeros, at most SESSION_OBJECT_PARENTS_MAX of them. Undefined when
 * the list does not fit that shape, so `setSessionObjects` refuses it too.
 */
export function sessionObjectParents(parents: readonly string[]): readonly string[] | undefined {
  const decoded = Schema.decodeUnknownOption(Parents)(parents);

  return Option.isNone(decoded) ? undefined : decoded.value;
}

/**
 * A switch on the setting, one per kind of session it can send to its own object besides a spawned
 * worker: `web` is a session the owner starts from the web app that is not an orchestrator,
 * `orchestrator` is a session started as an orchestrator, `chief` is the chief of staff, whose
 * record then names its session alone (chief.ts), `automation` is a run of an automation
 * (automations.ts) and `github` is a session a GitHub delivery starts (a comment thread or an
 * automatic pull request review, github-inbox.ts). Each is a separate switch, off unless stored as
 * true. Deliberately not `SessionObjectKind`, which `agent.ts` uses for the directory record's
 * object-hosted kind: that is what a session is, this is a switch about what to create.
 */
export type SessionObjectSwitchKind = "web" | "orchestrator" | "chief" | "automation" | "github";

/**
 * The stored `settings:session-objects` setting.
 *
 * `enabled` turns session-object spawns of workers on; when `parents` is present it limits them to
 * the parent sessions it names, and an empty list allows none. A setting stored before the list
 * existed is a plain boolean, which reads as `{ enabled }`: no list, so every spawn.
 *
 * `web`, `orchestrator`, `chief`, `automation` and `github` are the per-kind switches and mean
 * exactly what `SessionObjectSwitchKind` says; they are independent of `enabled` (the worker switch)
 * and of each other, so a stored `{ enabled: false, orchestrator: true }` is a valid setting:
 * orchestrators start in their own object, workers do not. Absent (or false) is off. A setting
 * stored before they existed has none of them, so each reads as off. A stored switch of any other
 * type is off too, and never affects `enabled` or `parents`.
 *
 * `chief` gates creation of the chief of staff in its own object. Read the setting back before
 * relying on a write during a rolling deploy, as with `automation` below.
 *
 * `automation` is read by `Automations.admit` (automations.ts) on every run, from `owner`'s cached
 * read of this setting: on, the run is claimed in its document and created in an object of its own
 * (agent.ts's `Agent.startAutomationRun`); off, the run is a conversation in `owner`, as it always
 * was. A write can still land in the window a deploy overlaps: a PUT handled by this build can reach
 * an `owner` still on the previous build, whose decode does not know the field — it stores the
 * setting without `automation` and answers 200 with what it stored, so the switch can be absent
 * although the PUT asked for it. Read the setting back before relying on such a write.
 *
 * `github` is read by the GitHub delivery path alone (github-inbox.ts), for the first delivery of
 * a thread.
 */
export type SessionObjectsSetting = {
  enabled: boolean;
  parents?: readonly string[];
  /** A session started from the web app that is not an orchestrator. */
  web?: boolean;
  /** A session started as an orchestrator. */
  orchestrator?: boolean;
  /**
   * The chief of staff: on, a new chief is created in its own object. A write can land in the
   * window a deploy overlaps, exactly as `automation`'s note below says.
   */
  chief?: boolean;
  /**
   * A run of an automation (automations.ts): on, it is created in an object of its own; off or absent,
   * it is a conversation in `owner`, as it always was.
   *
   * A write of it can land in the window a deploy overlaps: a PUT handled by this build can reach an
   * `owner` still on the previous build, whose decode does not know the field — it stores the setting
   * without `automation` and answers 200 with what it stored, so the switch can be absent although the
   * PUT asked for it. Read the setting back before relying on such a write.
   */
  automation?: boolean;
  /**
   * A session a GitHub delivery starts (github-inbox.ts): one per reviewed head and one per pull
   * request's comment thread. Read by the admission path, and nothing else.
   *
   * Its write crosses the same deploy window as `automation`'s note above, and this switch is read,
   * so the hazard is real here: an `owner` on the previous build decodes the setting without
   * `github`, stores it without the field, and answers 200 with what it stored — a switch the PUT
   * asked for, absent, and every delivery after it hosted in `owner`. Turn it on only after a deploy
   * has settled.
   */
  github?: boolean;
};

/**
 * Whether `setting` switches `kind` on, read from that kind's own field and nothing else. Pure, so
 * a caller that already holds the setting (`owner` caches it per instance) pays no storage read or
 * request to ask. `enabled` is the worker switch and does not gate another kind, and neither kind
 * gates the other; absent and false are both off.
 */
export function sessionObjectKindEnabled(
  setting: SessionObjectsSetting,
  kind: SessionObjectSwitchKind,
): boolean {
  return setting[kind] === true;
}

/**
 * Read `settings:session-objects`: a boolean written before the allowlist existed is a setting
 * with no list, and a stored value that does not decode as the expected value (a string in
 * `parents`, a null) reads as off rather than being spread into a malformed list.
 *
 * Decoding ignores a field this build does not know, so a value written by a later build (say one
 * with `web: true`) reads here as the setting it already knew, with the fields it knows exactly as
 * stored: nothing falls back to off because of an extra field. A kind switch this build knows is
 * read with `=== true`, so a value of the wrong type in one reads as that switch off — never as the
 * whole setting (workers included) off. The value is only read, never rewritten.
 */
export async function storedSessionObjects(
  storage: Pick<DurableObjectStorage, "get">,
): Promise<SessionObjectsSetting> {
  const stored = await storage.get<unknown>(SESSION_OBJECTS_KEY);

  if (stored === undefined) return { enabled: false };

  if (Schema.is(Schema.Boolean)(stored)) return { enabled: stored };

  const decoded = Schema.decodeUnknownOption(StoredSessionObjectsSetting)(stored);

  if (Option.isNone(decoded)) return { enabled: false };

  return {
    enabled: decoded.value.enabled,
    ...(decoded.value.parents !== undefined && { parents: [...decoded.value.parents] }),
    ...(decoded.value.web !== undefined && { web: decoded.value.web === true }),
    ...(decoded.value.orchestrator !== undefined && {
      orchestrator: decoded.value.orchestrator === true,
    }),
    ...(decoded.value.chief !== undefined && { chief: decoded.value.chief === true }),
    ...(decoded.value.automation !== undefined && {
      automation: decoded.value.automation === true,
    }),
    ...(decoded.value.github !== undefined && {
      github: decoded.value.github === true,
    }),
  };
}

/**
 * What `task_status` shows for a child that runs in its own session object.
 *
 * One schema and not two definitions: the same shape is what `statusFrom` carries across an object
 * boundary, so the type below is read from this schema and every answer from another build is
 * decoded with it (`readStatusAnswer`). A field added by a later build is dropped on the way in and
 * one this build knows but an older object never sent is simply absent.
 */
const RemoteStatusSchema = Schema.Struct({
  state: Schema.Literals(["running", "idle", "error"]),
  /** The tail of its last assistant message, when it wrote one. */
  lastAssistant: Schema.optional(Schema.String),
  /** Its recent transcript, one line per item, as Coordination.transcriptTail renders them. */
  tail: Schema.Array(Schema.String),
  /** The facts of its work, formatted (formatHandoffEvidence), when its object computes them. */
  evidence: Schema.optional(Schema.String),
  /**
   * Its title, so a wake's headline can name it as a local child's does. Optional: a wake without
   * it names the public id alone, and an older session object does not send it.
   */
  title: Schema.optional(Schema.String),
  /**
   * How its last turn stopped: `error` failed, `aborted` was cancelled. Both are read from the
   * transcript its object already scans for `status`, so a wake can say "failed"/"cancelled"
   * rather than "finished". Absent leaves the state's idle/error answer.
   */
  stopped: Schema.optional(Schema.Literals(["error", "aborted"])),
  /** Its last run's error message, when it failed (the same text a local wake's `Error:` shows). */
  errorMessage: Schema.optional(Schema.String),
  /**
   * Whether `owner` has confirmed its publication (the object's own `begun` mark, written once
   * `owner` says the parent's registry holds it). `false` is a worker whose spawn died in the
   * window between `owner` recording its home and the parent's registry commit: it exists, it can
   * report, and it is in no list, so a read of it is refused rather than served. Absent from an
   * object built before the field existed, which is read as published.
   */
  published: Schema.optional(Schema.Boolean),
});

export type RemoteStatus = typeof RemoteStatusSchema.Type;

/**
 * `answer` read as a status answer this build knows, or undefined.
 *
 * A status answer crosses an object boundary, where two builds can be running at once for the
 * first minutes after a deploy: an object built before a field existed answers without it (every
 * field but `state` and `tail` is optional, so its answer still reads), and an answer shaped some
 * other way — a build newer than this one, or a stub answering nothing — is undefined, which the
 * caller turns into its own refusal rather than a thrown tool call or a half-rendered transcript.
 */
export function readStatusAnswer(answer: RemoteStatus): RemoteStatus | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown
  // input and decoded here, before any of it is trusted.
  const value: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(RemoteStatusSchema)(value));
}

/**
 * What `owner`'s `statusFrom` answers a session object: the target's own status, or the refusal the
 * same read gets here (the target's object would not answer, or `owner`'s records do not place it).
 *
 * It crosses an object boundary, so the caller reads it through {@link readStatusFromAnswer}: an
 * `owner` one deploy behind has no `statusFrom` at all (the RPC rejects, which the caller catches)
 * and one ahead of this build may answer a shape it does not know, and either has to be a refusal
 * rather than a crash.
 */
const StatusFromAnswerSchema = Schema.Union([
  // `registered` rides on the answer a registration gets (`waitFrom`): whether the target's own
  // object took the waiter. Absent from a build that predates it and ignored everywhere the answer
  // is a plain status read, where the wait's own re-check covers an unregistered waiter either way.
  Schema.Struct({ status: RemoteStatusSchema, registered: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ error: Schema.String }),
]);

export type StatusFromAnswer = typeof StatusFromAnswerSchema.Type;

/** `answer` read as a `statusFrom` answer, or undefined: see {@link StatusFromAnswer}. */
export function readStatusFromAnswer(answer: StatusFromAnswer): StatusFromAnswer | undefined {
  // SAFETY: as above: an `owner` ahead of this build answers a shape its own type does not describe.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(StatusFromAnswerSchema)(wire));
}

/**
 * What a session in an object of its own answers a waiter registration (`registerWaiter`): the
 * waiter is in its `waiters` key, or the bound it keeps there is full and the wait is refused.
 *
 * It crosses an object boundary in both directions, so a caller reads it through
 * {@link readWaiterAnswer}: an object one deploy behind has no such method at all (the RPC rejects,
 * which the caller reads as "not registered" rather than as a failed call), and an answer shaped
 * some other way is read the same way — the waiter's own re-check completes the wait either way.
 */
const WaiterAnswerSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

export const WaiterAnswer = WaiterAnswerSchema;

export type WaiterAnswer = typeof WaiterAnswerSchema.Type;

/** `answer` read as a registration answer this build knows, or undefined. */
export function readWaiterAnswer(answer: WaiterAnswer): WaiterAnswer | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown
  // input and decoded here, before any of it is trusted.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(WaiterAnswerSchema)(wire));
}

/**
 * The token a child's config and briefing carry where its own public id goes.
 *
 * A remote child's public id does not exist until `create` mints it, and the branch its own
 * checkout runs on is named after it (`dolly/session-<id>`, workspace.ts). `Coordination` builds
 * the config and the worker briefing with this token in place and the session object replaces it
 * with the id it minted (resolveRemoteIds), so neither half has to guess.
 */
/**
 * The marker a child's own branch stands in for until its public id exists: a NUL, so no text a
 * parent or a user writes can carry the token by accident, and a task is never rewritten.
 */
const CHILD_MARK = "\u0000";

/** What `workspaceConfig` needs to name the child's own branch before the id exists. */
export const REMOTE_CHILD_PLACEHOLDER = `${CHILD_MARK}child${CHILD_MARK}`;

/** That branch name as it stands in a config or briefing until `create` mints the id. */
export const REMOTE_CHILD_TOKEN = branchFor(REMOTE_CHILD_PLACEHOLDER);

/** Everything the child's own object writes into the new conversation and its workspace. */
export type RemoteChildConfig = {
  /** The workspace document the child starts with: absent for a child with no checkout. */
  workspace?: WorkspaceState;
  /** How its worker briefing describes that checkout (child-report.ts). */
  checkout: ChildCheckout;
  /** The tools it may use, when its parent is read-only (READ_ONLY_TOOLS plus send_to_session). */
  tools?: readonly string[];
  /** It keeps ask_owner: only the chief's delegations do. */
  keepsAskOwner: boolean;
  /** The worker speed and auto-fallback it starts with, as today's spawn records them. */
  start: ChildStart;
  /** Its title: the task's first line. */
  title: string;
};

export interface RemoteSessions {
  /**
   * Whether a spawn from the session whose public id is `parentPublicId` runs in its own object.
   * The stored setting is answered from memory after its first read. `parentPublicId` is a thunk
   * because only a setting that names an allowlist needs it: off, or on for every spawn, never
   * resolves it, so a spawn there costs exactly the one in-memory answer it did before the list
   * existed. Only a setting that names a list pays for one resolution, and — when the id itself is
   * not listed — one batched read of the list's URL aliases (`session:<UUID>` keys) to match the
   * id a session is linked by, bounded by the allowlist's size.
   */
  enabled(parentPublicId: () => Promise<string>): Promise<boolean>;
  /**
   * Idempotent on spawnKey: mint the public id, record the home, adopt, write the child's
   * workspace/config, deliver the first prompt. `requestId` is the first prompt's idempotency
   * key, so a retried create delivers it once. `depth` is the PARENT's spawn depth, as the local
   * path reads it: the child's own depth is one more, and its object records that. The config and
   * the briefing name the child's own branch by REMOTE_CHILD_TOKEN, resolved with the public id
   * `create` minted (resolveRemoteIds).
   */
  create(input: {
    spawnKey: string;
    parentPublicId: string;
    model: string;
    thinkingLevel?: string;
    prompt: string;
    /**
     * SHA-256 of the parent's own task text (Coordination's `childPromptDigest`), the value the
     * parent's registry compares: the durable spawn claim compares this, not the resolved
     * briefing, so a retry with the same spawn key and different content is refused.
     *
     * Coordination always passes it. It is optional in the type only so a caller that predates it
     * still compiles; a claim that has none can refuse nothing, which is the old behaviour.
     */
    contentDigest?: string;
    requestId: string;
    workspace: RemoteChildConfig;
    mode: string;
    depth: number;
  }): Promise<RemoteChild | { error: string }>;
  /**
   * The message waits for the run in flight (`followUp`) rather than steering it, when asked: a
   * review hand-off queues behind the worker's work, as one delivered to a session here does.
   */
  deliver(
    publicId: string,
    message: {
      requestId: string;
      content: string;
      whenBusy?: "steer" | "followUp";
      /** Automation, which a read-only session refuses; a parent's message is not. */
      automated?: true;
    },
  ): Promise<{ ok: true } | { ok: false; error: string; permanent?: true }>;
  /**
   * Its state, tail and evidence, or with `stateOnly` just its state: the children list asks that
   * for each remote child it shows, so one list is a few live-task checks and no evidence scan.
   */
  status(publicId: string, lines: number, options?: { stateOnly?: boolean }): Promise<RemoteStatus>;
  stop(publicId: string): Promise<{ ok: boolean }>;
  /**
   * The parent's children registry now holds `publicId` (`create` returns before that commit, so
   * this is the separate second half): the session may publish its sidebar row. Called right after
   * the commit, and again by a retried spawn whose registry entry already exists, so a child that
   * began but was never recorded never appears and a recorded one converges. Idempotent.
   *
   * This is the parented creation path's step, and it is why `owner` refuses to publish a session no
   * parent's registry holds (agent.ts's `publishRemote`). A session with no parent, `owner` created
   * itself in an object of its own, is published by its own creator instead (`Agent.createWebSession`
   * → `publishRemote`, on the `session-origin:` record session-origin.ts writes): it is in no
   * parent's registry, so there is no commit to wait for.
   */
  publish(publicId: string): Promise<void>;
}

/**
 * `value` with REMOTE_CHILD_TOKEN replaced by the child's own branch name, once `create` has
 * minted its public id. Only what spawn built for the child carries the token: the marker inside
 * it is a NUL, which no task's own text carries, so a parent's words are never rewritten.
 */
const resolveBranch = (value: string, publicId: string) =>
  value.replaceAll(REMOTE_CHILD_TOKEN, branchFor(publicId));

/** One checkout config, named after the child once its public id is known. */
const resolveCheckoutConfig = (config: WorkspaceConfig, publicId: string): WorkspaceConfig => ({
  ...config,
  branch: resolveBranch(config.branch, publicId),
});

/**
 * One workspace document with its own checkout's branch named after the session, once its public id
 * exists: the same resolution `resolveRemoteIds` gives a child's config, for a creation whose
 * document is not a `RemoteChildConfig` (a web-app session `owner` starts itself, agent.ts's
 * `webCreation`, which has no briefing and no title).
 */
export function resolveWorkspaceIds(workspace: WorkspaceState, publicId: string): WorkspaceState {
  return {
    ...workspace,
    ...(workspace.config && {
      config: resolveCheckoutConfig(workspace.config, publicId),
    }),
    ...(workspace.attached && {
      attached: workspace.attached.map((attached) => resolveCheckoutConfig(attached, publicId)),
    }),
  };
}

/** The child's workspace document, with its own checkout's branch named after it. */
function resolveConfigIds(config: RemoteChildConfig, publicId: string): RemoteChildConfig {
  const workspace = config.workspace;

  return {
    ...config,
    ...(workspace && { workspace: resolveWorkspaceIds(workspace, publicId) }),
    checkout:
      config.checkout.kind === "shared" || config.checkout.kind === "isolated"
        ? { ...config.checkout, branch: resolveBranch(config.checkout.branch, publicId) }
        : config.checkout,
  };
}

/**
 * What spawn built for the child, with the id `create` minted in place of REMOTE_CHILD_TOKEN: its
 * workspace config, or its worker briefing (`parentSessionId` and the checkout note it renders).
 */
export function resolveRemoteIds(value: string, publicId: string): string;
export function resolveRemoteIds(value: RemoteChildConfig, publicId: string): RemoteChildConfig;
export function resolveRemoteIds(
  value: string | RemoteChildConfig,
  publicId: string,
): string | RemoteChildConfig {
  return Schema.is(Schema.String)(value)
    ? resolveBranch(value, publicId)
    : resolveConfigIds(value, publicId);
}
