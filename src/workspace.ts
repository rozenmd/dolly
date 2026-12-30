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
      // oxlint-disable-next-line no-control-regex -- Reject control characters in a portable pattern.
      Schema.isPattern(/^[^\x00-\x1f\x7f-\x9f]+$/u),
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

  readOnly?: true;
};

export const branchFor = (id: string) => `dolly/session-${id}`;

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

export type WorkspaceState = {
  config: WorkspaceConfig | null;
  readOnly?: true;
  attached?: WorkspaceConfig[];
  activeRepository?: string;

  pin?: string;

  reviewTarget?: { repository: string; number: number; sha: string };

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

export function selectRepository(
  state: WorkspaceState,
  input: { action: "checkout" | "attach"; repository: string; ref?: string },
  id: string,
) {
  const existing = [state.config, ...(state.attached ?? [])].find(
    (item) => item?.repository.toLowerCase() === input.repository.toLowerCase(),
  );

  if (existing && input.ref && input.ref !== existing.ref && input.ref !== existing.branch)
    throw new Error(
      `Configured base ref: ${JSON.stringify(existing.ref)}${existing.branch ? ` (configured working branch: ${JSON.stringify(existing.branch)})` : ""}. ` +
        "Call checkout/attach without ref or with either configured name to reuse the checkout, not switch, resolve or verify HEAD or refresh a remote branch; run git rev-parse HEAD. " +
        "To read another commit, git fetch origin <full sha> or git fetch origin refs/pull/<N>/head, " +
        "pin the SHA with git rev-parse 'FETCH_HEAD^{commit}', then use git show <sha>:<path> or git diff <base sha>...<sha> if a merge base is available. " +
        "To test trusted code, use git worktree add --detach <path> <sha> with a fresh sibling path outside the checkout. " +
        "Install dependencies there from scratch; never symlink or copy node_modules. Remove it with git worktree remove <path>.",
    );

  if (!existing) {
    const config = workspaceConfig(
      { ...input, networkHosts: state.config?.networkHosts ?? [] },
      id,
      { readOnly: isReadOnly(state) },
    );

    if (!state.config && input.action === "checkout") state.config = config;
    else state.attached = [...(state.attached ?? []), config];
  }

  state.activeRepository = existing?.repository ?? input.repository;
}

export function isReadOnly(state: WorkspaceState | null | undefined) {
  return state?.readOnly === true || state?.config?.readOnly === true;
}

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

export const READ_ONLY_GITHUB_ACTIONS: ReadonlySet<string> = new Set([
  "repositories",
  "read_file",
  "list_files",
  "read_pull_request",
  "list_pull_request_files",
  "list_pull_request_comments",
  "list_pull_request_images",
  "read_pull_request_checks",
  "list_workflow_runs",
  "list_workflow_jobs",
  "read_job_log",
  "create_review",
  "reply_to_review_comment",
  "resolve_review_thread",
]);

export const READ_ONLY_TOOLS = [
  "shell",
  "shell_jobs",
  "read_file",
  "github",
  "workspace",
  "papercuts",
  "dolly",
] as const;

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

function sandboxFor(state: WorkspaceState | null | undefined, config: WorkspaceConfig, id: string) {
  const owner = state?.sharedWith ?? id;

  const base =
    config.repository === state?.config?.repository
      ? owner
      : `${owner}:repo:${config.repository.toLowerCase()}`;

  return state?.pin ? `${base}@${state.pin}` : base;
}

export function activeWorkspace(
  state: WorkspaceState | null | undefined,
  id: string,
  restriction?: { repository: string | null },
) {
  const config = restriction
    ? [state?.config, ...(state?.attached ?? [])].find(
        (item) => item?.repository.toLowerCase() === restriction.repository,
      )
    : (state?.attached?.find((item) => item.repository === state.activeRepository) ??
      state?.config);

  if (!config) return null;

  return { config, sandboxId: sandboxFor(state, config, id) };
}

export function workspaceSandboxes(state: WorkspaceState | null | undefined, id: string) {
  return [...(state?.config ? [state.config] : []), ...(state?.attached ?? [])].map((config) =>
    sandboxFor(state, config, id),
  );
}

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

export function workspacePrompt(
  state: WorkspaceState | null | undefined,

  visibility: Readonly<Record<string, Visibility>> = {},
  restriction?: { repository: string | null },
) {
  const active = activeWorkspace(state, "context", restriction)?.config;
  const primary = restriction ? active : state?.config;
  const visible = (repository: string) => visibility[repository] ?? "unknown";

  const selection = {
    primary: primary?.repository ?? restriction?.repository ?? null,
    ...(primary && { primaryVisibility: visible(primary.repository) }),
    active: active?.repository ?? null,
    ref: active?.ref ?? null,
    branch: active?.branch ?? null,
    attached: (restriction ? [] : (state?.attached ?? [])).map((repo) => ({
      repository: repo.repository,
      visibility: visible(repo.repository),
      ref: repo.ref,
      branch: repo.branch,
    })),
  };

  return [
    "Repository selection for this session (configuration, not proof of GitHub access or a completed checkout):",
    JSON.stringify(selection),
    restriction
      ? "This automatic review can only list and check out the reviewed repository. GitHub reads outside it require GitHub to confirm the other repository is public. Shell and relative read_file use the reviewed repository's checkout. You can fetch earlier commits from origin. The papercuts tool can only log against the reviewed repository."
      : state?.config
        ? "When the user refers to this project or its short name, use the configured primary repository above; do not ask them which owner/repository it is. For a coding task, use workspace checkout with that full owner/repository to verify access and prepare or reuse its checkout. This does not reset existing changes."
        : "This session has no primary repository. Use workspace repositories to discover enrolled repos, then attach the one the user names. Ask only if the repository name is unknown or ambiguous.",
    ...(restriction
      ? []
      : [
          "Shell and relative read_file, write_file and edit_file paths use the active repo's /workspace/repo. Each attachment has its own sandbox. Use workspace attach to activate another repo without replacing the primary or losing changes.",
        ]),
    "An empty repository discovery/enrolment list does not establish that a known selected repo is inaccessible. Try the selected repo directly with workspace checkout and report the actual authorization or checkout error. Do not treat repository selection as an authorization grant.",
    "If GitHub access is denied, explain the concrete configuration step from the tool result. Never claim that no repository access is available merely because discovery returned an empty list.",
    `Visibility is GitHub's: public, private, internal, or unknown (treat unknown as private). ${PUBLIC_WRITE_RULE} Writes to a public repository that name a repository the App can reach that isn't public are refused.`,
    restriction || isReadOnly(state)
      ? "This session is read-only. Read code and run commands; its GitHub writes are its one review, a github create_review COMMENT on the pull request and commit it was started for, and github resolve_review_thread on that pull request's threads Dolly started, including findings posted by earlier review rounds (each head is reviewed in a new session), once it has verified their fixes. Thread replies, write_file, edit_file, commits, pushes and opening or editing pull requests are refused, and git push from the shell is rejected."
      : "workspace push and open_pull_request use the branch above. With git in the shell you may push (or force-push) any branch except the repository's default branch, such as an existing PR's head branch; deleting branches and pushing tags are refused.",
  ].join("\n");
}

export const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

export type WorkspaceSnapshot = { id: string; turnId?: string; savedAt?: number };

export type WorkspaceRestore = {
  restoredAt: number;

  unsavedSince: number;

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

export const CHECKPOINT_TIMEOUT_MS = 5 * 60_000;

export function checkpointTimeoutMessage(timeoutMs: number, previous: WorkspaceSnapshot | null) {
  const limit =
    timeoutMs % 60_000 === 0 ? `${timeoutMs / 60_000} minutes` : `${timeoutMs / 1000} seconds`;

  const restorePoint = previous
    ? `The restore point is the last completed save, snapshot ${previous.id}${previous.savedAt ? ` saved at ${new Date(previous.savedAt).toISOString()}` : ""}${previous.turnId ? ` (end of turn ${previous.turnId})` : ""}.`
    : "No save had completed, so a container restart recreates the checkout from its ref.";

  return [
    `Workspace save timed out: the container snapshot did not finish within ${limit}.`,
    `${restorePoint} Changes made after it survive only while the container that made them keeps running, until a later turn-end save succeeds; if that container stops first, they are discarded and the next repository tool reports it. Push important work to GitHub.`,
  ].join("\n");
}

export type WorkspaceSetup = {
  state: "queued" | "checkout" | "installing" | "ready" | "warning" | "failed";
  updatedAt: number;
  error?: string;

  dependencies?: "installed" | "failed";
};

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

  const baseOnly = config.readOnly ? "DOLLY_CHECKOUT_BASE_ONLY=1 " : "";

  return `${baseOnly}sh /usr/local/lib/dolly-checkout.sh ${remote} ${shellQuote(config.ref)} ${shellQuote(config.branch)}`;
}

export const PUSH_SCAN_LIMIT = 24_000;

export function pushScanScript(names: readonly string[], revisions: readonly string[]) {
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
