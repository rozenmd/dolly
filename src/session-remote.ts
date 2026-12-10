import * as Schema from "effect/Schema";
import type { ChildCheckout } from "./child-report";
import type { ChildStart } from "./coordination";
import { branchFor, type WorkspaceConfig, type WorkspaceState } from "./workspace";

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
  /**
   * Its title, so a wake's headline can name it as a local child's does. Optional: a wake without
   * it names the public id alone, and an older session object does not send it.
   */
  title?: string;
  /**
   * How its last turn stopped: `error` failed, `aborted` was cancelled. Both are read from the
   * transcript its object already scans for `status`, so a wake can say "failed"/"cancelled"
   * rather than "finished". Absent leaves the state's idle/error answer.
   */
  stopped?: "error" | "aborted";
  /** Its last run's error message, when it failed (the same text a local wake's `Error:` shows). */
  errorMessage?: string;
};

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
  /** The stored setting. Off by default. Only gates NEW spawns. */
  enabled(): Promise<boolean>;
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
    message: { requestId: string; content: string; whenBusy?: "steer" | "followUp" },
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Its state, tail and evidence, or with `stateOnly` just its state: the children list asks that
   * for each remote child it shows, so one list is a few live-task checks and no evidence scan.
   */
  status(publicId: string, lines: number, options?: { stateOnly?: boolean }): Promise<RemoteStatus>;
  stop(publicId: string): Promise<{ ok: boolean }>;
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

/** The child's workspace document, with its own checkout's branch named after it. */
function resolveConfigIds(config: RemoteChildConfig, publicId: string): RemoteChildConfig {
  const workspace = config.workspace;

  return {
    ...config,
    ...(workspace && {
      workspace: {
        ...workspace,
        ...(workspace.config && {
          config: resolveCheckoutConfig(workspace.config, publicId),
        }),
        ...(workspace.attached && {
          attached: workspace.attached.map((attached) => resolveCheckoutConfig(attached, publicId)),
        }),
      },
    }),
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
