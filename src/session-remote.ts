import type { ChildCheckout } from "./child-report";
import type { ChildStart } from "./coordination";
import type { WorkspaceState } from "./workspace";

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

/** What `task_status` shows for a child that runs in its own session object. */
export type RemoteStatus = {
  state: "running" | "idle" | "error";
  /** The tail of its last assistant message, when it wrote one. */
  lastAssistant?: string;
  /** Its recent transcript, one line per item, as Coordination.transcriptTail renders them. */
  tail: string[];
  /** The facts of its work, formatted (formatHandoffEvidence), when its object computes them. */
  evidence?: string;
};

/**
 * The token a child's config and briefing carry where its own public id goes.
 *
 * A remote child's public id does not exist until `create` mints it, and the branch its own
 * checkout runs on is named after it (`dolly/session-<id>`, workspace.ts). `Coordination` builds
 * the config and the worker briefing with this token in place and the session object replaces it
 * with the id it minted (resolveRemoteIds), so neither half has to guess.
 */
export const REMOTE_CHILD_TOKEN = "dolly/session-{child}";

/** What `workspaceConfig` needs to name the child's own branch before the id exists. */
export const REMOTE_CHILD_PLACEHOLDER = "{child}";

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
  /** The stored setting. Off by default. Only gates NEW spawns. */
  enabled(): Promise<boolean>;
  /**
   * Idempotent on spawnKey: mint the public id, record the home, adopt, write the child's
   * workspace/config, deliver the first prompt. `requestId` is the first prompt's idempotency
   * key, so a retried create delivers it once. Every string in `workspace` and in `prompt` that
   * holds REMOTE_CHILD_TOKEN is resolved with the public id it minted (resolveRemoteIds).
   */
  create(input: {
    spawnKey: string;
    parentPublicId: string;
    model: string;
    thinkingLevel?: string;
    prompt: string;
    requestId: string;
    workspace: RemoteChildConfig;
    mode: string;
    depth: number;
  }): Promise<RemoteChild | { error: string }>;
  deliver(
    publicId: string,
    message: { requestId: string; content: string },
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  status(publicId: string, lines: number): Promise<RemoteStatus>;
  stop(publicId: string): Promise<{ ok: boolean }>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Replace REMOTE_CHILD_TOKEN with the public id `create` minted, through a config and the prompt
 * built from it. The token is a whole branch name (`dolly/session-{child}`), not a bare brace
 * placeholder, so replacing it in a task's own text is a no-op: only what spawn built for the
 * child carries it.
 */
export function resolveRemoteIds<T>(value: T, publicId: string): T {
  const branch = `dolly/session-${publicId}`;

  if (typeof value === "string") return value.replaceAll(REMOTE_CHILD_TOKEN, branch) as T;

  if (Array.isArray(value))
    return value.map((item) => resolveRemoteIds(item, publicId)) as unknown as T;

  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveRemoteIds(item, publicId)]),
    ) as T;

  return value;
}
