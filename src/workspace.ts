import { defineDoc } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { Repository } from "./github-contracts";
import { PUBLIC_WRITE_RULE, type Visibility } from "./repository-privacy";

export const WorkspaceInput = Schema.Struct({
  repository: Repository,
  ref: Schema.optional(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(200),
      Schema.isPattern(/^[^\p{Cc}]+$/u),
    ),
  ),
  networkHosts: Schema.optional(
    Schema.Array(
      Schema.String.check(
        Schema.isPattern(/^(?=.{1,253}$)(?=.*[a-zA-Z])[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/),
      ),
    ),
  ),
});

export type WorkspaceConfig = Omit<typeof WorkspaceInput.Type, "networkHosts" | "ref"> & {
  branch: string;
  ref: string;
  networkHosts: string[];
  /**
   * A read-only session (an automatic review) reads code and comments on pull requests but never
   * changes a repository: its git transport refuses pushes and its tools refuse writes.
   */
  readOnly?: true;
};

/** The branch a session's own checkout runs on: one name, built in one place. */
export const branchFor = (id: string) => `dolly/session-${id}`;

/**
 * `id` names the session the checkout belongs to: its public id outside `owner`, where a
 * conversation id is only unique per object (Agent.publicIdFor). A child spawned into its own
 * session object is named after an id that does not exist yet, so spawn passes
 * REMOTE_CHILD_PLACEHOLDER and the object that adopts it resolves the branch (session-remote.ts).
 */
export function workspaceConfig(
  input: typeof WorkspaceInput.Type,
  id: string,
  options: { readOnly?: boolean } = {},
): WorkspaceConfig {
  const config: WorkspaceConfig = {
    repository: input.repository,
    ref: input.ref ?? "HEAD",
    networkHosts: Array.from(input.networkHosts ?? []),
    branch: branchFor(id),
  };

  if (options.readOnly) config.readOnly = true;

  return config;
}

/** The primary repository stays fixed; additional repositories have isolated checkouts. */
export type WorkspaceState = {
  config: WorkspaceConfig | null;
  attached?: WorkspaceConfig[];
  activeRepository?: string;
  /**
   * The commit a read-only review session is pinned to. Each pin gets its own sandboxes, so a
   * review of a new head never reads an earlier review's checkout (see pinReviewWorkspace).
   */
  pin?: string;
  /**
   * The one review an automatic review session may publish, set by the host when it pins the
   * checkout. Its GitHub writes are held to exactly this pull request, head and COMMENT event,
   * whatever the model asks for, since its prompt carries other people's PR comments.
   */
  reviewTarget?: { repository: string; number: number; sha: string };
  /**
   * The conversation whose checkouts this one works in: a child session spawned to share its
   * parent's checkout (spawn_task without isolatedWorktree) uses the parent's sandboxes, so it
   * sees and builds on the parent's uncommitted work instead of a fresh clone.
   */
  sharedWith?: string;
};

export const ConversationWorkspace = defineDoc<WorkspaceState>({
  kind: "app.workspace",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ config: null }),
  checkpointWhen: () => false,
});

export const WorkspaceRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("repositories") }),
  Schema.Struct({ action: Schema.Literal("diagnostics") }),
  Schema.Struct({
    action: Schema.Literal("restart"),
    discardUncheckpointed: Schema.Literal(true),
  }),
  Schema.Struct({
    action: Schema.Literals(["checkout", "attach"]),
    repository: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(201)),
    ref: WorkspaceInput.fields.ref,
  }),
  Schema.Struct({ action: Schema.Literal("status") }),
  Schema.Struct({ action: Schema.Literal("wait_for_dependencies") }),
  Schema.Struct({ action: Schema.Literal("diff") }),
  Schema.Struct({
    action: Schema.Literal("commit"),
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  }),
  Schema.Struct({ action: Schema.Literal("push") }),
  Schema.Struct({
    action: Schema.Literal("open_pull_request"),
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    body: Schema.String.check(Schema.isMaxLength(32768)),
  }),
]);

// Providers need an object at the root, not a union whose properties are hidden in anyOf.
// Keep WorkspaceRequest as the stricter, action-specific execution validator.
export const WorkspaceToolInput = Schema.Struct({
  action: Schema.Literals([
    "repositories",
    "diagnostics",
    "restart",
    "checkout",
    "attach",
    "status",
    "wait_for_dependencies",
    "diff",
    "commit",
    "push",
    "open_pull_request",
  ]),
  repository: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(201))),
  ref: WorkspaceInput.fields.ref,
  message: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))),
  title: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  body: Schema.optional(Schema.String.check(Schema.isMaxLength(32768))),
  discardUncheckpointed: Schema.optional(Schema.Boolean),
});

/** Selecting a repository never reuses another repository's sandbox or resets a checkout. */
export function selectRepository(
  state: WorkspaceState,
  input: { action: "checkout" | "attach"; repository: string; ref?: string },
  id: string,
) {
  const existing = [state.config, ...(state.attached ?? [])].find(
    (item) => item?.repository.toLowerCase() === input.repository.toLowerCase(),
  );

  if (existing && input.ref && existing.ref !== input.ref)
    throw new Error(
      "This repository already has a checkout at another ref; switch without a ref to preserve its changes",
    );

  if (!existing) {
    // Repositories attached to a read-only session are read-only too.
    const config = workspaceConfig(
      { ...input, networkHosts: state.config?.networkHosts ?? [] },
      id,
      { readOnly: isReadOnly(state) },
    );

    if (!state.config && input.action === "checkout") state.config = config;
    // Assign a new array rather than `(state.attached ??= []).push(config)`: in a Pi doc
    // transaction the array `??=` just assigned is a copy, so a push into it was lost and the
    // first attach of a session fell back to the primary checkout.
    else state.attached = [...(state.attached ?? []), config];
  }

  state.activeRepository = existing?.repository ?? input.repository;
}

/** Whether a session is read-only: fixed when it is created, never upgraded. */
export function isReadOnly(state: WorkspaceState | null | undefined) {
  return state?.config?.readOnly === true;
}

/** Workspace actions a read-only session may use: they inspect checkouts, never commit or push. */
export const READ_ONLY_WORKSPACE_ACTIONS: ReadonlySet<string> = new Set([
  "repositories",
  "diagnostics",
  "restart",
  "checkout",
  "attach",
  "status",
  "wait_for_dependencies",
  "diff",
]);

/**
 * Workspace actions that read `owner`'s GitHub App configuration: the App itself, for a repository
 * lookup and an installation token. A session object holds none of it, so it refuses these until
 * that configuration is lent to it (and `open_pull_request` refuses before its push, so a branch is
 * never published for a pull request that cannot be opened).
 */
export const GITHUB_WORKSPACE_ACTIONS: ReadonlySet<string> = new Set([
  "checkout",
  "attach",
  "open_pull_request",
]);

/** GitHub actions a read-only session may use: reads, plus reviews and replies on pull requests. */
export const READ_ONLY_GITHUB_ACTIONS: ReadonlySet<string> = new Set([
  "repositories",
  "read_file",
  "list_files",
  "read_pull_request",
  "list_pull_request_files",
  "list_pull_request_comments",
  "list_pull_request_images",
  "read_pull_request_checks",
  "list_workflow_jobs",
  "read_job_log",
  "create_review",
  "reply_to_review_comment",
  "resolve_review_thread",
]);

/** The only tools a read-only session is offered. An allowlist, so tools added later stay out. */
export const READ_ONLY_TOOLS = [
  "shell",
  "shell_jobs",
  "read_file",
  "github",
  "workspace",
  "papercuts",
  "dolly",
] as const;

/**
 * Why a read-only session's GitHub write is refused, or undefined when it may go ahead: only the
 * review its host pinned, as a COMMENT on exactly that pull request and head, and resolving
 * threads on that pull request (GitHub.execute then checks this App started each one).
 * Thread replies and writes from a session with no pinned review are refused.
 */
export function reviewWriteRefusal(
  state: WorkspaceState | null | undefined,
  operation: {
    action: string;
    repository?: string;
    number?: number;
    commit_id?: string;
    event?: string;
  },
) {
  const target = state?.reviewTarget;
  const pull = target && `${target.repository}#${target.number}`;

  if (target && operation.action === "resolve_review_thread")
    return operation.repository?.toLowerCase() === target.repository &&
      operation.number === target.number
      ? undefined
      : `This automatic review session can only resolve Dolly's own review threads on ${pull}.`;

  if (!target || operation.action !== "create_review")
    return "This automatic review session can only publish its one review with create_review and resolve Dolly's own review threads with resolve_review_thread.";

  if (
    operation.repository?.toLowerCase() !== target.repository ||
    operation.number !== target.number ||
    operation.commit_id !== target.sha ||
    operation.event !== "COMMENT"
  )
    return `This automatic review session can only publish one COMMENT review on ${pull} at commit ${target.sha}.`;

  return undefined;
}

export const READ_ONLY_REFUSAL =
  "This session is read-only: it can read code and comment on pull requests, but cannot change files, commit, push, open or edit pull requests. Ask with /dolly in a pull request comment, or start a new session, to make changes.";

/**
 * The sandbox that holds `config`'s checkout for `id`: the session's public id, so two objects'
 * sessions of the same conversation number never share a sandbox (Agent.publicIdFor). A child that
 * shares its parent's checkout is named by the parent's id (`sharedWith`), never its own.
 */
function sandboxFor(state: WorkspaceState | null | undefined, config: WorkspaceConfig, id: string) {
  const owner = state?.sharedWith ?? id;

  const base =
    config.repository === state?.config?.repository
      ? owner
      : `${owner}:repo:${config.repository.toLowerCase()}`;

  return state?.pin ? `${base}@${state.pin}` : base;
}

export function activeWorkspace(state: WorkspaceState | null | undefined, id: string) {
  const config =
    state?.attached?.find((item) => item.repository === state.activeRepository) ?? state?.config;

  if (!config) return null;

  return { config, sandboxId: sandboxFor(state, config, id) };
}

/** Every sandbox holding one of this conversation's checkouts, primary first. */
export function workspaceSandboxes(state: WorkspaceState | null | undefined, id: string) {
  return [...(state?.config ? [state.config] : []), ...(state?.attached ?? [])].map((config) =>
    sandboxFor(state, config, id),
  );
}

/**
 * Point a read-only review session at exactly `sha`, in sandboxes of its own. A sandbox never
 * switches its checkout to another ref, and the review transcript lives in the conversation, so a
 * review of a new head gets fresh sandboxes instead. Checkouts of earlier heads are left as they
 * were; earlier attachments are dropped with them.
 */
export function pinReviewWorkspace(
  state: WorkspaceState,
  repository: string,
  number: number,
  sha: string,
  id: string,
) {
  state.reviewTarget = { repository: repository.toLowerCase(), number, sha };

  if (state.pin === sha && state.config?.ref === sha) return;
  state.config = workspaceConfig({ repository, ref: sha }, id, { readOnly: true });
  state.pin = sha;
  delete state.attached;
  delete state.activeRepository;
}

/** Configuration is context for the model, not an access grant or a claim that checkout succeeded. */
export function workspacePrompt(
  state: WorkspaceState | null | undefined,
  /** Each selected repository's visibility, by name; a missing one is unknown. */
  visibility: Readonly<Record<string, Visibility>> = {},
) {
  const active = activeWorkspace(state, "context")?.config;
  const visible = (repository: string) => visibility[repository] ?? "unknown";

  const selection = {
    primary: state?.config?.repository ?? null,
    ...(state?.config && { primaryVisibility: visible(state.config.repository) }),
    active: active?.repository ?? null,
    ref: active?.ref ?? null,
    branch: active?.branch ?? null,
    attached: (state?.attached ?? []).map((repo) => ({
      repository: repo.repository,
      visibility: visible(repo.repository),
      ref: repo.ref,
      branch: repo.branch,
    })),
  };

  return [
    "Repository selection for this session (configuration, not proof of GitHub access or a completed checkout):",
    JSON.stringify(selection),
    state?.config
      ? "When the user refers to this project or its short name, use the configured primary repository above; do not ask them which owner/repository it is. For a coding task, use workspace checkout with that full owner/repository to verify access and prepare or reuse its checkout. This does not reset existing changes."
      : "This session has no primary repository. Use workspace repositories to discover enrolled repos, then attach the one the user names. Ask only if the repository name is unknown or ambiguous.",
    "Shell and relative read_file, write_file and edit_file paths use the active repo's /workspace/repo. Each attachment has its own sandbox. Use workspace attach to activate another repo without replacing the primary or losing changes.",
    "An empty repository discovery/enrolment list does not establish that a known selected repo is inaccessible. Try the selected repo directly with workspace checkout and report the actual authorization or checkout error. Do not treat repository selection as an authorization grant.",
    "If GitHub access is denied, explain the concrete configuration step from the tool result. Never claim that no repository access is available merely because discovery returned an empty list.",
    `Visibility is GitHub's: public, private, internal, or unknown (treat unknown as private). ${PUBLIC_WRITE_RULE} Writes to a public repository that name a repository the App can reach that isn't public are refused.`,
    isReadOnly(state)
      ? "This session is read-only. Read code and run commands; its GitHub writes are its one review, a github create_review COMMENT on the pull request and commit it was started for, and github resolve_review_thread on that pull request's threads Dolly started, including findings posted by earlier review rounds (each head is reviewed in a new session), once it has verified their fixes. Thread replies, write_file, edit_file, commits, pushes and opening or editing pull requests are refused, and git push from the shell is rejected."
      : "workspace push and open_pull_request use the branch above. With git in the shell you may push (or force-push) any branch except the repository's default branch, such as an existing PR's head branch; deleting branches and pushing tags are refused.",
  ].join("\n");
}

/** Values are passed as shell arguments, never interpreted as source. */
export const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

export type WorkspaceSnapshot = { id: string; turnId?: string; savedAt?: number };

/**
 * Recorded when a stopped container is replaced while it had changes newer than the
 * last save. Returned once, by the next repository tool, so the loss is never silent.
 */
export type WorkspaceRestore = {
  restoredAt: number;
  /** When the first unsaved change was made in the lost container. */
  unsavedSince: number;
  /** null when no save existed and the checkout was recreated from the configured ref. */
  snapshot: WorkspaceSnapshot | null;
  ref: string;
  branch: string;
};

export function restoreNotice(restore: WorkspaceRestore) {
  const since = new Date(restore.unsavedSince).toISOString();
  const recovery = `Changes made since ${since} (uncommitted files and unpushed commits) are gone. Run git status and git log to see what remains, and redo lost edits before relying on them. Work you already pushed is still on GitHub: if a push is rejected because ${restore.branch} has moved on, run git fetch origin ${restore.branch} and rebase onto or reset to origin/${restore.branch}.`;

  if (!restore.snapshot)
    return `WORKSPACE RESTARTED: the sandbox container stopped and no saved snapshot existed, so the checkout was recreated from ${restore.ref}. ${recovery}`;

  const saved = restore.snapshot.savedAt
    ? ` saved at ${new Date(restore.snapshot.savedAt).toISOString()}`
    : "";

  const turn = restore.snapshot.turnId ? ` (end of turn ${restore.snapshot.turnId})` : "";

  return `WORKSPACE RESTORED: the sandbox container stopped and was restored to snapshot ${restore.snapshot.id}${saved}${turn}. ${recovery}`;
}

/**
 * A turn-end container snapshot must finish within this. Snapshots copy the whole checkout,
 * including installed dependencies (1–3 GB is common), and production saves of ~2 GB took up to
 * ~2 minutes while many sessions saved at once; the earlier 2-minute limit failed those. The save
 * holds the workspace permit, so queued input and commands wait at most this long for a stall.
 */
export const CHECKPOINT_TIMEOUT_MS = 5 * 60_000;

/** Why a turn-end save failed on timeout, and what that leaves at risk. */
export function checkpointTimeoutMessage(timeoutMs: number, previous: WorkspaceSnapshot | null) {
  const limit =
    timeoutMs % 60_000 === 0 ? `${timeoutMs / 60_000} minutes` : `${timeoutMs / 1000} seconds`;

  const restorePoint = previous
    ? `The restore point is the last completed save, snapshot ${previous.id}${previous.savedAt ? ` saved at ${new Date(previous.savedAt).toISOString()}` : ""}${previous.turnId ? ` (end of turn ${previous.turnId})` : ""}.`
    : "No save had completed, so a container restart recreates the checkout from its ref.";

  // The first line is the papercut signature: keep varying details off it. Later lines are also
  // read from diagnostics after the container may have stopped, so they claim nothing about now.
  return [
    `Workspace save timed out: the container snapshot did not finish within ${limit}.`,
    `${restorePoint} Changes made after it survive only while the container that made them keeps running, until a later turn-end save succeeds; if that container stops first, they are discarded and the next repository tool reports it. Push important work to GitHub.`,
  ].join("\n");
}

export type WorkspaceSetup = {
  state: "queued" | "checkout" | "installing" | "ready" | "warning" | "failed";
  updatedAt: number;
  error?: string;
  /**
   * Set on a warning. "installed": the toolchain and declared dependencies are in place and only
   * the repository's own .agents/setup reported problems, so builds and checks can usually run.
   * "failed": installing the toolchain or dependencies failed, so commands that need them won't.
   */
  dependencies?: "installed" | "failed";
};

/** Fixed, read-only diagnostics: never print environment, process arguments or user file contents. */
export const checkoutDiagnosticsScript = `set +e
printf '\\ncheckout phase\\n'
cat /workspace/checkout-phase
printf '\\nprocesses (no arguments)\\n'
ps -eo pid,ppid,stat,etime,comm
printf '\\nlock metadata (no contents)\\n'
stat /workspace/repo/.git/index.lock
printf '\\nworkspace metadata\\n'
stat /workspace/ready /workspace/repo /workspace/repo/.git
exit 0`;

export function checkoutScript(config: WorkspaceConfig) {
  const remote = shellQuote(`http://github.workspace/${config.repository}.git`);

  return `sh /usr/local/lib/dolly-checkout.sh ${remote} ${shellQuote(config.ref)} ${shellQuote(config.branch)}`;
}

/** The most candidate text a push scan returns; more fails the push rather than being cut. */
export const PUSH_SCAN_LIMIT = 24_000;

/**
 * What a push of `revisions` would publish that might name any of `names`, for the public-write
 * guard: from the messages of their commits no remote branch has yet and the lines those commits
 * add, including lines a merge commit adds itself (a combined diff, so conflict resolutions count).
 * A shallow checkout's base commit is left out, since its diff is the whole tree that is already
 * on GitHub. Only each match with the characters around it comes back, enough for privateMentions
 * to check its bounds, so the check stays cheap however large the push. Any git failure, or more
 * than PUSH_SCAN_LIMIT characters of candidates, exits non-zero: the push is then refused.
 */
export function pushScanScript(names: readonly string[], revisions: readonly string[]) {
  // GitHub names hold only letters, digits, `-`, `_`, `.` and the owner's `/`.
  const patterns = names
    .map((name) => `-e ${shellQuote(`.?${name.replace(/[^A-Za-z0-9/_-]/g, "\\$&")}.{0,2}`)}`)
    .join(" ");

  const revs = revisions.map(shellQuote).join(" ");

  return `set -o pipefail
shallow=$(sed 's/^/^/' "$(git rev-parse --git-dir)/shallow" 2>/dev/null)
matches=$({ git log --format=%B ${revs} $shallow --not --remotes &&
  git log -p --cc --format= --no-color --no-ext-diff ${revs} $shallow --not --remotes |
  { grep -a -E '^[ +]?\\+' || test $? = 1; }
} | { grep -a -i -o -E ${patterns} || test $? = 1; } | sort -u) || exit 2
if [ \${#matches} -gt ${PUSH_SCAN_LIMIT} ]; then echo "too many candidates" >&2; exit 3; fi
printf '%s\\n' "$matches"`;
}
