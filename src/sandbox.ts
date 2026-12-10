import { DurableObject } from "cloudflare:workers";
import { Files, SandboxFileError } from "@cloudflare/sandbox";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import {
  GIT_GRANT_IDLE_MS,
  GIT_GRANT_MAX_MS,
  WorkspaceOutbound,
  type GitFactsRequest,
  type GitFactsResult,
  type GitGrantRequest,
  type GitGrantResult,
  type GitPolicyResult,
  type GitRefusal,
} from "./git-transport";
import {
  CHECKPOINT_TIMEOUT_MS,
  checkoutScript,
  checkoutDiagnosticsScript,
  checkpointTimeoutMessage,
  restoreNotice,
  type WorkspaceConfig,
  type WorkspaceRestore,
  type WorkspaceSnapshot,
  type WorkspaceSetup,
  shellQuote,
} from "./workspace";
import { attempt, OperationError } from "./operations";
import { LineWindow, describeWindow, type FileRange } from "./file-window";
import { applyEdit, diffStats, MAX_EDIT_BYTES, type DiffStats, type Edit } from "./file-edit";
import { exceptionDetails, redact } from "./diagnostics";
import {
  isRunCancelled,
  RUN_CANCELLED,
  OutputRelay,
  OutputTail,
  RUN_CANCELLED_MESSAGE,
  type RunCancelled,
  SHELL_OUTPUT_LIMIT,
  SHELL_TIMEOUT_EXIT_CODE,
  SHELL_TIMEOUT_MAX_SECONDS,
} from "./shell-output";
import type { Env } from "./env";
import type { Agent } from "./agent";
import { ATTACHMENT_PATH } from "./attachment-files";
import { FILE_KEY, type StagedFile } from "./files";
import {
  BROWSER_PORT_HEADER,
  isWebSocketUpgrade,
  localOrigin,
  logTail,
  withoutEdgeHeaders,
  PREVIEW_RECORD_KEY,
  PREVIEW_TOKEN_HEADER,
  PREVIEW_SCREENSHOT_WAIT_MS,
  PREVIEW_START_WAIT_MS,
  PREVIEW_TTL_MS,
  PreviewPort,
  previewUnavailable,
  readinessHints,
  type PreviewEnd,
  type PreviewRecord,
  type PreviewStatus,
} from "./preview";
import * as Schema from "effect/Schema";
import previewSupervisor from "../container/preview.py?raw";
import { EXEC_SCRIPT } from "./exec-script";
import {
  MAX_PREVIEW_TICKETS,
  PREVIEW_TICKET_HEADER,
  PREVIEW_TICKET_MS,
  ticketSecret,
} from "./preview-socket";
import { guidance } from "./guidance";
import skillsInventory from "../container/skills.py?raw";
import jobSupervisor from "../container/job.py?raw";
import {
  SHELL_JOB_DIRECTORY,
  SHELL_JOB_LIMIT,
  SHELL_JOB_MAX_SECONDS,
  SHELL_JOB_STATUS_MAX_BYTES,
  SHELL_JOB_TAIL_BYTES,
  newShellJobId,
  shellJobFiles,
  type ShellJobRecord,
  type ShellJobStarted,
  type ShellJobStatus,
} from "./shell-job";

const PREVIEW_DIRECTORY = "/workspace/.dolly-preview";
const PREVIEW_SUPERVISOR = `${PREVIEW_DIRECTORY}/supervisor.py`;
const PREVIEW_LOG = `${PREVIEW_DIRECTORY}/preview.log`;
const JOB_SUPERVISOR = `${SHELL_JOB_DIRECTORY}/job.py`;
const JOB_RECORD_PREFIX = "shell-job:";

/** Finished job records kept for shell_jobs list; older ones are forgotten. */
const JOB_RECORDS_KEPT = 30;

/** Files attached to prompts that this sandbox writes (see syncAttachments). */
const ATTACHMENTS_KEY = "attachments:staged";

/**
 * The newest staged attachments kept (about 150 bytes each). A file older than this that a
 * container has never written is not written later; that takes this many newer files staged in
 * the same sandbox first.
 */
const MAX_STAGED_FILES = 1000;

const isStagedFile = (file: StagedFile) =>
  FILE_KEY.test(file.key) &&
  ATTACHMENT_PATH.test(file.path) &&
  Number.isSafeInteger(file.size) &&
  file.size > 0;

const CA_BUNDLE = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

/** The environment of an agent command: its own variables, then fixed git and TLS settings. */
const commandEnv = (env: Readonly<Record<string, string>>, command: string) => ({
  ...env,
  DOLLY_COMMAND: command,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_SSL_CAINFO: CA_BUNDLE,
  CURL_CA_BUNDLE: CA_BUNDLE,
  SSL_CERT_FILE: CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: CA_BUNDLE,
});

type RunningPreview = {
  token: string;
  port: number;
  startedAt: number;
  expiresAt: number;
  process: ExecProcess;
  exited: boolean;
  /** Whether the server has answered on its port at least once. */
  ready: boolean;
  /** Unused WebSocket tickets by secret; they end with the preview (preview-socket.ts). */
  tickets: Map<string, PreviewTicket>;
  /** Why a used ticket's upgrade failed at the dev server, by secret, for the shim to report. */
  socketFailures: Map<string, { message: string; expiresAt: number }>;
};

/** What one preview WebSocket may open: the page's path, origin and cookies, until expiresAt. */
type PreviewTicket = { path: string; hostname: string; cookie?: string; expiresAt: number };

type InitializationTiming = {
  operation: string;
  startedAt: number;
  state: "running" | "succeeded" | "failed" | "interrupted";
  elapsedMs?: number;
};

type ContainerInitialization = InitializationTiming & {
  id: string;
  wasRunning: boolean;
  restoringSnapshot: boolean;
  steps: InitializationTiming[];
};

/** Drain output without retaining unbounded bytes. Scoped cancellation releases the stream reader. */
export const readBounded = Effect.fn("Sandbox.readBounded")(function* (
  stream: ReadableStream<Uint8Array> | null,
  options: { readonly limit: number },
) {
  if (!stream) return "";

  return yield* Effect.acquireUseRelease(
    Effect.sync(() => stream.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const bytes = new Uint8Array(options.limit);
        let retained = 0;

        while (true) {
          const chunk = yield* attempt("sandbox.stream.read", () => reader.read());

          if (chunk.done) return new TextDecoder().decode(bytes.subarray(0, retained));

          const prefix = chunk.value.subarray(0, bytes.length - retained);
          bytes.set(prefix, retained);
          retained += prefix.length;
        }
      }),
    (reader) =>
      attempt("sandbox.stream.cancel", () => reader.cancel()).pipe(
        Effect.catch((cause) =>
          Effect.logWarning({ event: "stream_cleanup_failed", error: exceptionDetails(cause) }),
        ),
        Effect.ensuring(Effect.sync(() => reader.releaseLock())),
      ),
  );
});

/** Drain output into a bounded tail, relaying it as text as it arrives. */
export const drainStream = Effect.fn("Sandbox.drainStream")(function* (
  stream: ReadableStream<Uint8Array> | null,
  tail: OutputTail,
  relay?: OutputRelay,
) {
  if (!stream) return;

  yield* Effect.acquireUseRelease(
    Effect.sync(() => stream.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const decoder = new TextDecoder();

        while (true) {
          const chunk = yield* attempt("sandbox.stream.read", () => reader.read());

          if (chunk.done) {
            relay?.push(decoder.decode());

            return;
          }

          tail.push(chunk.value);
          relay?.push(decoder.decode(chunk.value, { stream: true }));
        }
      }),
    (reader) =>
      attempt("sandbox.stream.cancel", () => reader.cancel()).pipe(
        Effect.catch((cause) =>
          Effect.logWarning({ event: "stream_cleanup_failed", error: exceptionDetails(cause) }),
        ),
        Effect.ensuring(Effect.sync(() => reader.releaseLock())),
      ),
  );
});

/** Where a streamed command's output goes: bounded tails for the result, and an optional live relay. */
type StreamedOutput = {
  readonly stdout: OutputTail;
  readonly stderr: OutputTail;
  readonly relay?: OutputRelay;
};

const CONTAINER_UNCONFIGURED = "Sandbox Container binding is not configured";

/** Options of {@link Sandbox.run}. */
export type RunOptions = {
  /** Seconds before the command is stopped; default 60, at most `SHELL_TIMEOUT_MAX_SECONDS`. */
  readonly timeout?: number;
  /** Names the run for {@link Sandbox.cancel}. */
  readonly executionId?: string;
  /** Receives stdout and stderr as text as they arrive, in batches. */
  readonly onOutput?: (text: string) => void | Promise<void>;
};

/** A foreground shell command that `Sandbox.detach` can move to the background. */
type Detachable = { readonly detach: AbortController };

/** Resolves with no result once `signal` aborts; never otherwise. */
function whenDetached(signal: AbortSignal) {
  return Effect.promise(
    () =>
      new Promise<Option.Option<never>>((resolve) => {
        if (signal.aborted) resolve(Option.none());
        else signal.addEventListener("abort", () => resolve(Option.none()), { once: true });
      }),
  );
}

/** Options of {@link Sandbox.shell}. */
export type ShellOptions = RunOptions & {
  /** Start in the background and return at once. */
  readonly background?: boolean;
};

/** A command's result. `timedOut` commands were stopped, and carry their output so far. */
export type RunResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut?: true;
  /** Why a shell tool command was stopped rather than moved to the background. */
  readonly note?: string;
};

/** A shell tool command's result: finished, still running in the background, or refused. */
export type ShellOutcome = RunResult | ShellJobStarted | ReturnType<typeof guidance>;

/** Stream a file through a line window, cancelling the read once the window is full. */
export const readWindow = Effect.fn("Sandbox.readWindow")(function* (
  stream: ReadableStream<Uint8Array> | null,
  range: FileRange,
) {
  const window = new LineWindow(range);

  if (stream)
    yield* Effect.acquireUseRelease(
      Effect.sync(() => stream.getReader()),
      (reader) =>
        Effect.gen(function* () {
          const decoder = new TextDecoder();

          while (true) {
            const chunk = yield* attempt("sandbox.stream.read", () => reader.read());

            if (chunk.done) {
              window.push(decoder.decode());

              return;
            }

            if (window.push(decoder.decode(chunk.value, { stream: true }))) return;
          }
        }),
      (reader) =>
        attempt("sandbox.stream.cancel", () => reader.cancel()).pipe(
          Effect.catch((cause) =>
            Effect.logWarning({ event: "stream_cleanup_failed", error: exceptionDetails(cause) }),
          ),
          Effect.ensuring(Effect.sync(() => reader.releaseLock())),
        ),
    );

  const complete = !window.done;

  return describeWindow(window.finish(), complete ? window.totalLines : undefined);
});

/** The container filesystem operations the file tools use. */
type FileSystem = Pick<Files, "stat" | "readFile" | "writeFile" | "mkdir">;

/** A file tool result: the file's absolute path and its line-level change. */
export type FileChange = DiffStats & {
  readonly path: string;
  /** write_file only: the file did not exist before. */
  readonly created?: boolean;
  /** edit_file only: how many matches of old_string were replaced. */
  readonly replacements?: number;
};

/**
 * A file tool request the model can correct (a missing or ambiguous match, a
 * directory, binary or oversized file). It is returned as data rather than thrown
 * across RPC, which is reserved for sandbox and transport failures.
 */
class FileRefusal extends Schema.TaggedError<FileRefusal>()("FileRefusal", {
  message: Schema.String,
}) {}

/** A completed change, or why the request was refused without touching the file. */
export type FileResult = { readonly change: FileChange } | { readonly refused: string };

/**
 * How long the platform keeps an idle container. A running command is not activity by itself:
 * every command that ran past this in production (5-6 minute test suites) finished, and then the
 * container was stopped within seconds, taking the turn's unsaved edits with it. So a running
 * command, and a running turn (see keepAlive), register activity every KEEPALIVE_MS.
 */
const INACTIVITY_TIMEOUT_MS = 300_000;
const KEEPALIVE_MS = 60_000;

/** A command timeout in whole seconds, within what the shell tool accepts. */
const commandTimeout = (seconds: number) =>
  Math.min(Math.max(Math.ceil(seconds), 1), SHELL_TIMEOUT_MAX_SECONDS);

/** Stop a supervised command: TERM reaches its isolated process group, then KILL if it lingers. */
const terminate = (process: ExecProcess) =>
  attempt("sandbox.process.terminate", async () => {
    // The supervisor forwards TERM to the command's isolated group,
    // then escalates and waits. Do not kill just its shell.
    process.kill(15);
    await process.exitCode;
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* Effect.try(() => process.kill(9)).pipe(Effect.ignore);
        yield* Effect.logWarning({
          event: "process_cleanup_failed",
          error: redact(Cause.pretty(cause)),
        });
      }),
    ),
  );

/** What `job.py status` prints. */
const JobReport = Schema.Struct({
  state: Schema.Literals(["running", "exited", "lost", "missing"]),
  exitCode: Schema.optional(Schema.Number),
  timedOut: Schema.optional(Schema.Boolean),
  stopped: Schema.optional(Schema.Boolean),
  startedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  finishedAt: Schema.optional(Schema.Number),
  stdout: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
  stdoutBytes: Schema.optional(Schema.Number),
  stderrBytes: Schema.optional(Schema.Number),
});

const decodeJobReport = (text: string) => {
  try {
    return Schema.decodeUnknownOption(JobReport)(JSON.parse(text)).pipe(
      Option.map(({ startedAt, ...report }) => ({
        ...report,
        startedAt: startedAt ?? undefined,
      })),
    );
  } catch {
    return Option.none();
  }
};

/** A setup that failed before the installer could report: nothing says dependencies are in. */
const setupFailure = (cause: Cause.Cause<unknown>) => ({
  error: redact(Cause.pretty(cause)).slice(-2000),
  dependencies: "failed" as const,
});

const refuse = (message: string) => new FileRefusal({ message });

const fileResult = (operation: Effect.Effect<FileChange, FileRefusal | OperationError>) =>
  operation.pipe(
    Effect.map((change): FileResult => ({ change })),
    Effect.catchTag("FileRefusal", (refusal) =>
      Effect.succeed<FileResult>({ refused: refusal.message }),
    ),
  );

/** A file's metadata, or null when nothing exists at the path. */
async function statIfPresent(files: FileSystem, path: string, signal: AbortSignal) {
  try {
    return await files.stat(path, { signal });
  } catch (cause) {
    if (SandboxFileError.is(cause) && cause.code === "ENOENT") return null;

    throw cause;
  }
}

/** A whole UTF-8 file for editing, or null when it does not exist yet. */
const readText = Effect.fn("Sandbox.readText")(function* (files: FileSystem, path: string) {
  const stat = yield* attempt("sandbox.file.stat", (signal) => statIfPresent(files, path, signal));

  if (!stat) return null;

  if (stat.type !== "file") return yield* refuse(`${path} is a ${stat.type}, not a regular file`);

  if (stat.size > BigInt(MAX_EDIT_BYTES))
    return yield* refuse(
      `${path} is larger than ${MAX_EDIT_BYTES / 1024 / 1024} MiB; change it with shell instead`,
    );

  const response = yield* attempt("sandbox.file.open", (signal) =>
    files.readFile(path, { signal }),
  );

  const bytes = yield* attempt("sandbox.file.read", () => response.arrayBuffer());

  // ignoreBOM keeps a byte-order mark in the text, so rewriting the file preserves it.
  return yield* attempt("sandbox.file.decode", async () =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  ).pipe(Effect.mapError(() => refuse(`${path} is not UTF-8 text; change it with shell instead`)));
});

const writeText = Effect.fn("Sandbox.writeText")(function* (
  files: FileSystem,
  path: string,
  content: string,
) {
  yield* attempt("sandbox.file.write", (signal) => files.writeFile(path, content, { signal }));
});

const writeChange = Effect.fn("Sandbox.writeChange")(function* (
  files: FileSystem,
  path: string,
  content: string,
) {
  const before = yield* readText(files, path);
  const parent = path.slice(0, path.lastIndexOf("/"));

  if (before === null && parent)
    yield* attempt("sandbox.file.mkdir", (signal) =>
      files.mkdir(parent, { recursive: true, signal }),
    );

  yield* writeText(files, path, content);

  const change: FileChange = {
    path,
    created: before === null,
    ...diffStats(before ?? "", content),
  };

  return change;
});

const editChange = Effect.fn("Sandbox.editChange")(function* (
  files: FileSystem,
  path: string,
  edit: Edit,
) {
  const before = yield* readText(files, path);

  if (before === null) return yield* refuse(`${path} does not exist; use write_file to create it`);

  const edited = applyEdit(before, path, edit);

  if (!edited.ok) return yield* refuse(edited.message);

  yield* writeText(files, path, edited.text);

  const change: FileChange = {
    path,
    replacements: edited.replacements,
    ...diffStats(before, edited.text),
  };

  return change;
});

interface SandboxState extends DurableObjectState {
  readonly exports: Cloudflare.Exports & {
    WorkspaceOutbound: LoopbackForExport<typeof WorkspaceOutbound>;
  };
}

/** Whether a git guard was asked for a repository this checkout does not hold. */
const pinned = (checkout: { repository: string | undefined }, repository: string) =>
  checkout.repository === undefined ||
  checkout.repository.toLowerCase() !== repository.toLowerCase();

export class Sandbox extends DurableObject<Env> {
  private readonly permit = Semaphore.makeUnsafe(1);
  private initialized = false;
  private prepared = false;
  /** When this object last registered container activity (touch), in memory only. */
  private lastActivity = 0;
  /** How long a turn-end snapshot may take; tests shorten it. */
  private checkpointTimeoutMs = CHECKPOINT_TIMEOUT_MS;
  /**
   * Git tokens by scope, in memory only and never stored: a token minted for this checkout's one
   * repository, reused for the rest of the git operation (see GIT_GRANT_IDLE_MS).
   */
  private readonly gitGrants = new Map<
    "read" | "write",
    { token: string; at: number; used: number }
  >();
  /** How long a token serves consecutive git requests, and for how long at most; tests shorten them. */
  private gitGrantIdleMs = GIT_GRANT_IDLE_MS;
  private gitGrantMaxMs = GIT_GRANT_MAX_MS;
  /**
   * What a guard needs from this object's own storage, read once per object: the Agent object that
   * hosts the session (`workspace:agent`, written by `prepare`), the checkout's repository, and
   * whether that checkout is read-only.
   */
  private gitCheckout:
    | { agent: string; repository: string | undefined; readOnly: boolean; recorded: boolean }
    | undefined;
  private setupAbort: AbortController | undefined;
  private setupOperations = 0;
  /** In-progress `run` calls by execution ID, for `cancel`. */
  private readonly executions = new Map<string, AbortController>();
  /** Cancelled execution IDs whose run had not arrived yet, with when they were cancelled. */
  private readonly earlyCancels = new Map<string, number>();
  /** In-progress foreground shell commands by execution ID, for `detach`. */
  private readonly detachable = new Map<string, Detachable>();
  private dependencySetup: Promise<void> | undefined;
  private dependencyAbort: AbortController | undefined;
  private readonly loopback: SandboxState["exports"];
  private preview?: RunningPreview;
  private initialization?: ContainerInitialization;
  /** Whether this container has the current job supervisor; reset when a container starts. */
  private jobSupervisorInstalled = false;
  /** Supervisors of commands moved to the background, so their handles outlive the call. */
  private readonly jobProcesses = new Map<string, ExecProcess>();
  /**
   * Whether every staged attachment is known to be on this container's disk, in memory only: a new
   * container, a newly staged file or an evicted object checks again (see syncAttachments).
   */
  private attachmentsSynced = false;
  /** Bumped on each stage, so a sync that read an older list never marks a newer one synced. */
  private attachmentsGeneration = 0;

  constructor(ctx: SandboxState, env: Env) {
    super(ctx, env);
    this.loopback = ctx.exports;
  }

  private timeInitialization = Effect.fn("Sandbox.timeInitialization")(function* <A, E>(
    this: Sandbox,
    initialization: ContainerInitialization,
    operation: string,
    effect: Effect.Effect<A, E>,
    retain = true,
  ) {
    const timing: InitializationTiming =
      operation === "total"
        ? initialization
        : { operation, startedAt: Date.now(), state: "running" };

    if (operation !== "total" && retain) initialization.steps.push(timing);

    const context = {
      sandboxId: String(this.ctx.id),
      initializationId: initialization.id,
      operation,
      wasRunning: initialization.wasRunning,
      reused: !retain,
    };

    yield* Effect.logInfo({
      event: "sandbox_initialization_step",
      ...context,
      phase: "started",
      startedAt: timing.startedAt,
    });

    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          timing.elapsedMs = Date.now() - timing.startedAt;
          timing.state = "succeeded";

          if (Exit.isFailure(exit))
            timing.state = Exit.hasInterrupts(exit) ? "interrupted" : "failed";

          yield* Effect.logInfo({
            event: "sandbox_initialization_step",
            ...context,
            phase: timing.state,
            elapsedMs: timing.elapsedMs,
            restoringSnapshot: initialization.restoringSnapshot,
          });
        }),
      ),
    );
  });

  private container = Effect.fn("Sandbox.container")(function* (
    this: Sandbox,
  ): Effect.fn.Return<Container, OperationError | Cause.TimeoutError> {
    const container = this.ctx.container;

    if (!container)
      return yield* new OperationError({
        operation: "sandbox.container",
        message: CONTAINER_UNCONFIGURED,
        details: null,
      });

    if (container.running && this.initialized) {
      const inactivity = attempt("sandbox.inactivity", () =>
        container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );

      if (this.initialization)
        yield* this.timeInitialization(
          this.initialization,
          "sandbox.inactivity",
          inactivity,
          false,
        );
      else yield* inactivity;

      return container;
    }

    const initialization: ContainerInitialization = {
      id: crypto.randomUUID(),
      operation: "total",
      startedAt: Date.now(),
      state: "running",
      wasRunning: container.running,
      restoringSnapshot: false,
      steps: [],
    };

    this.initialization = initialization;

    return yield* this.timeInitialization(
      initialization,
      "total",
      Effect.gen({ self: this }, function* () {
        const workspace = yield* this.timeInitialization(
          initialization,
          "workspace.read",
          attempt("workspace.read", () => this.ctx.storage.get<WorkspaceConfig>("workspace")),
        );

        const wasRunning = container.running;

        const snapshot = yield* this.timeInitialization(
          initialization,
          "workspace.snapshot.read",
          attempt("workspace.snapshot.read", () =>
            this.ctx.storage.get<WorkspaceSnapshot>("snapshot:checkpoint"),
          ),
        );

        initialization.restoringSnapshot = !wasRunning && Boolean(snapshot);

        if (!wasRunning) {
          // Reap any installer belonging to the previous container before
          // authorizing or starting setup in its replacement.
          this.dependencyAbort?.abort();
          yield* this.timeInitialization(
            initialization,
            "workspace.dependencies.cleanup",
            attempt(
              "workspace.dependencies.cleanup",
              () => this.dependencySetup ?? Promise.resolve(),
            ),
          );
          this.dependencySetup = undefined;
          this.dependencyAbort = undefined;
          yield* this.timeInitialization(
            initialization,
            "workspace.start",
            attempt("workspace.start", () =>
              Promise.resolve(
                container.start({
                  ...(snapshot
                    ? { containerSnapshot: { id: snapshot.id } }
                    : { image: container.images.sandbox }),
                  instance: "standard-3",
                  enableInternet: false,
                }),
              ),
            ),
          );
          this.initialized = false;
          this.prepared = false;
          this.attachmentsSynced = false;
          this.jobSupervisorInstalled = false;
          this.jobProcesses.clear();

          // The previous container held changes newer than the last save. They are
          // gone now; record it so the next repository tool says so explicitly.
          if (workspace)
            yield* this.timeInitialization(
              initialization,
              "workspace.restore.record",
              this.recordRestore(workspace, snapshot ?? null),
            );
        }

        if (workspace) {
          const outbound = this.loopback.WorkspaceOutbound({
            props: { ...workspace, sandbox: String(this.ctx.id) },
          });

          yield* this.timeInitialization(
            initialization,
            "workspace.network.http",
            attempt("workspace.network.http", () => container.interceptAllOutboundHttp(outbound)),
          );
          yield* this.timeInitialization(
            initialization,
            "workspace.network.https",
            attempt("workspace.network.https", () =>
              container.interceptOutboundHttps("*", outbound),
            ),
          );

          if (wasRunning || snapshot) {
            // A Durable Object eviction does not necessarily stop its container.
            // Reuse that live checkout, but never infer readiness for a fresh image.
            this.initialized = true;

            const setup = yield* this.timeInitialization(
              initialization,
              "workspace.setup.read",
              attempt("workspace.setup.read", () =>
                this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
              ),
            );

            const ready = yield* this.timeInitialization(
              initialization,
              "workspace.restore.probe",
              this.execute(
                "test -f /workspace/ready && test -d /workspace/repo/.git",
                "/workspace",
                120,
                container,
              ).pipe(
                Effect.mapError((error) =>
                  snapshot && !wasRunning
                    ? new OperationError({
                        operation: "workspace.restore",
                        message: `Unable to restore snapshot ${snapshot.id}: ${exceptionDetails(error).message}`,
                        details: null,
                      })
                    : error,
                ),
                Effect.tap((result) =>
                  snapshot && !wasRunning && result.exitCode !== 0
                    ? Effect.fail(
                        new OperationError({
                          operation: "workspace.restore",
                          message:
                            "Snapshot is missing its prepared checkout; refusing a fresh clone",
                          details: { snapshotId: snapshot.id },
                        }),
                      )
                    : Effect.void,
                ),
                Effect.onError(() =>
                  Effect.sync(() => {
                    this.initialized = false;
                  }),
                ),
              ),
            );

            this.prepared =
              ready.exitCode === 0 &&
              ((!wasRunning && Boolean(snapshot)) ||
                setup?.state === "installing" ||
                setup?.state === "ready" ||
                setup?.state === "warning");
          }
        }

        this.initialized = true;

        yield* this.timeInitialization(
          initialization,
          "sandbox.inactivity",
          attempt("sandbox.inactivity", () =>
            container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
          ),
        );

        return container;
      }),
    );
  });

  private execute = Effect.fn("Sandbox.execute")(function* (
    this: Sandbox,
    command: string,
    cwd: string,
    timeout = 60,
    initializingContainer?: Container,
    env: Readonly<Record<string, string>> = {},
    streamed?: StreamedOutput,
  ) {
    // Initialization probes must not recursively re-enter container() when a
    // lazy container startup fails.
    const container = initializingContainer ?? (yield* this.container());
    const startedAt = Date.now();
    this.lastActivity = startedAt;

    const context = {
      sandboxId: String(this.ctx.id),
      initializationId: this.initialization?.id,
      executionId: crypto.randomUUID(),
      timeoutSeconds: timeout,
    };

    let exited = false;

    yield* Effect.logInfo({ event: "sandbox_execution", ...context, phase: "started", startedAt });

    return yield* Effect.acquireUseRelease(
      attempt("sandbox.exec", (signal) =>
        container.exec(["python3", "/usr/local/lib/dolly-exec.py", EXEC_SCRIPT], {
          cwd,
          signal,
          env: commandEnv(env, command),
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.logInfo({
            event: "sandbox_execution",
            ...context,
            phase: "process_started",
            elapsedMs: Date.now() - startedAt,
          }),
        ),
      ),
      (process) =>
        Effect.raceFirst(
          Effect.all(
            {
              stdout: streamed
                ? drainStream(process.stdout, streamed.stdout, streamed.relay).pipe(
                    Effect.map(() => streamed.stdout.text()),
                  )
                : readBounded(process.stdout, { limit: 32_768 }),
              stderr: streamed
                ? drainStream(process.stderr, streamed.stderr, streamed.relay).pipe(
                    Effect.map(() => streamed.stderr.text()),
                  )
                : readBounded(process.stderr, { limit: 32_768 }),
              exitCode: attempt("sandbox.exit", () => process.exitCode).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    exited = true;
                  }),
                ),
              ),
            },
            { concurrency: "unbounded" },
          ),
          // Never completes: keeps the container alive for as long as the command runs.
          this.heartbeat(container),
        ),
      (process) => (exited ? Effect.void : terminate(process)),
    ).pipe(
      Effect.timeout(`${timeout} seconds`),
      Effect.onExit((exit) =>
        Effect.logInfo({
          event: "sandbox_execution",
          ...context,
          phase: Exit.isSuccess(exit) ? "completed" : "failed",
          elapsedMs: Date.now() - startedAt,
          exitCode: Exit.isSuccess(exit) ? exit.value.exitCode : undefined,
          interrupted: Exit.hasInterrupts(exit),
        }),
      ),
    );
  });

  /**
   * Register container activity: renew the inactivity timeout and run a no-op process. Which of
   * the two the platform counts is not documented, so both are done; failures are ignored, since
   * a container that is gone is reported by the next repository tool.
   */
  private touch(container: Container) {
    this.lastActivity = Date.now();

    return Effect.all([
      attempt("sandbox.inactivity", () => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)),
      attempt("sandbox.keepalive", async (signal) => {
        const process = await container.exec(["true"], { signal });

        await process.exitCode;
      }),
    ]).pipe(Effect.timeout("30 seconds"), Effect.ignore);
  }

  /** Touch the container every KEEPALIVE_MS, forever: race it against the work it covers. */
  private heartbeat(container: Container): Effect.Effect<never> {
    return Effect.forever(
      Effect.sleep(`${KEEPALIVE_MS / 1000} seconds`).pipe(Effect.andThen(this.touch(container))),
    );
  }

  /**
   * Called by the agent while a turn works (before each model request), so a turn that spends
   * minutes without repository tools doesn't lose its unsaved changes to the inactivity
   * timeout. Never starts a container, and touches it at most once per KEEPALIVE_MS.
   */
  async keepAlive() {
    const container = this.ctx.container;

    if (!container?.running || !this.initialized) return false;

    if (Date.now() - this.lastActivity >= KEEPALIVE_MS)
      await Effect.runPromise(this.touch(container));

    return true;
  }

  private checkout = Effect.fn("Sandbox.checkout")(function* (
    this: Sandbox,
    config: WorkspaceConfig,
  ) {
    const started = Date.now();
    const context = { sandboxId: this.ctx.id.toString(), timeoutSeconds: 120 };
    yield* Effect.logInfo({ event: "workspace_checkout_started", ...context });

    return yield* Effect.gen({ self: this }, function* () {
      const result = yield* this.execute(checkoutScript(config), "/workspace", 120);

      if (result.exitCode !== 0)
        return yield* new OperationError({
          operation: "workspace.checkout",
          message: `Git checkout failed (exit ${result.exitCode}): ${redact(
            (result.stderr.trim() || result.stdout.trim() || "No command output").slice(-2000),
          )}`,
          details: {
            ...result,
            stdout: redact(result.stdout),
            stderr: redact(result.stderr),
          },
        });

      yield* Effect.logInfo({
        event: "workspace_checkout_succeeded",
        ...context,
        elapsedMs: Date.now() - started,
      });
    }).pipe(
      Effect.onError((cause) =>
        Effect.gen({ self: this }, function* () {
          // Log before collecting diagnostics so a failed/hung probe cannot hide the original failure.
          yield* Effect.logError({
            event: "workspace_checkout_failed",
            ...context,
            elapsedMs: Date.now() - started,
            error: redact(Cause.pretty(cause)),
          });
          const diagnostics = yield* this.execute(checkoutDiagnosticsScript, "/workspace", 10);
          yield* Effect.logWarning({
            event: "workspace_checkout_diagnostics",
            ...context,
            exitCode: diagnostics.exitCode,
            stdout: redact(diagnostics.stdout),
            stderr: redact(diagnostics.stderr),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning({
              event: "workspace_checkout_diagnostics_failed",
              ...context,
              error: redact(Cause.pretty(cause)),
            }),
          ),
        ),
      ),
    );
  });

  private setupStatus(
    state: WorkspaceSetup["state"],
    error?: string,
    dependencies?: WorkspaceSetup["dependencies"],
  ) {
    const status: WorkspaceSetup = { state, updatedAt: Date.now() };

    if (error) status.error = redact(error).slice(-2000);

    if (dependencies) status.dependencies = dependencies;

    return attempt("workspace.setup.status", () =>
      this.ctx.storage.put("workspace:setup", status),
    ).pipe(
      Effect.tap(() =>
        Effect.logInfo({
          event: "workspace_setup",
          sandboxId: String(this.ctx.id),
          ...status,
        }),
      ),
    );
  }

  /** Called only by the durable run-end task, never by setup or individual commands. */
  checkpoint(turnId: string) {
    return Effect.runPromise(
      this.permit.withPermit(
        Effect.gen({ self: this }, function* () {
          const previous = yield* attempt("workspace.snapshot.read", () =>
            this.ctx.storage.get<WorkspaceSnapshot>("snapshot:checkpoint"),
          );

          if (previous?.turnId === turnId) return previous;

          // Saving must never resurrect a stopped container or clone over lost work.
          if (!this.ctx.container?.running) return null;
          const container = yield* this.container();

          if (!this.prepared) return null;

          const setup = yield* attempt("workspace.setup.read", () =>
            this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
          );

          if (setup?.state === "installing") this.startDependencySetup(container);

          // Setup writes the same filesystem. Join it without making reads or
          // shell commands wait; never snapshot a partially restored archive.
          yield* attempt(
            "workspace.dependencies.wait",
            () => this.dependencySetup ?? Promise.resolve(),
          );
          const started = Date.now();
          yield* Effect.logInfo({
            event: "workspace_checkpoint_started",
            sandboxId: String(this.ctx.id),
            turnId,
          });

          return yield* Effect.gen({ self: this }, function* () {
            const snapshotName = `workspace-${crypto.randomUUID()}`;

            const snapshot = yield* attempt("workspace.checkpoint", async (signal) => {
              while (true) {
                try {
                  return await container.snapshotContainer({ name: snapshotName });
                } catch (error) {
                  if (
                    !exceptionDetails(error).message.includes(
                      "A snapshot is already in progress for this container",
                    )
                  )
                    throw error;

                  await scheduler.wait(1_000);

                  if (signal.aborted) throw signal.reason;
                }
              }
            }).pipe(
              Effect.timeout(`${this.checkpointTimeoutMs} millis`),
              // A bare "Operation timed out after '5m'" told nobody what was at stake. The platform
              // snapshot itself cannot be cancelled: a later save waits for it ("already in progress").
              Effect.catchTag("TimeoutError", () =>
                Effect.fail(
                  new OperationError({
                    operation: "workspace.checkpoint",
                    message: checkpointTimeoutMessage(this.checkpointTimeoutMs, previous ?? null),
                    details: { turnId, timeoutMs: this.checkpointTimeoutMs },
                  }),
                ),
              ),
            );

            const saved: WorkspaceSnapshot = { id: snapshot.id, turnId, savedAt: Date.now() };
            yield* this.publishSnapshot(saved);
            yield* Effect.logInfo({
              event: "workspace_checkpoint_succeeded",
              sandboxId: String(this.ctx.id),
              turnId,
              size: snapshot.size,
              elapsedMs: Date.now() - started,
            });

            return saved;
          }).pipe(
            Effect.onError((cause) =>
              Effect.gen({ self: this }, function* () {
                const error = redact(Cause.pretty(cause));
                yield* attempt("workspace.snapshot.error", () =>
                  this.ctx.storage.put("snapshot:error", { turnId, error }),
                ).pipe(Effect.ignore);
                yield* Effect.logError({
                  event: "workspace_checkpoint_failed",
                  sandboxId: String(this.ctx.id),
                  turnId,
                  elapsedMs: Date.now() - started,
                  error,
                });
              }),
            ),
          );
        }),
      ),
    );
  }

  private publishSnapshot(snapshot: WorkspaceSnapshot) {
    return attempt("workspace.checkpoint.save", () =>
      this.ctx.storage.transaction(async (tx) => {
        await tx.put("snapshot:checkpoint", snapshot);
        await tx.delete("snapshot:error");
        // Runs under the foreground permit, so no change can land between the
        // container snapshot and this acknowledgement.
        await tx.delete("workspace:unsaved");
      }),
    );
  }

  /** Called under the permit before a repository command or file write may change files. */
  private markUnsaved() {
    return attempt("workspace.unsaved", () =>
      this.ctx.storage.transaction(async (tx) => {
        if (!(await tx.get<number>("workspace:unsaved")))
          await tx.put("workspace:unsaved", Date.now());
      }),
    );
  }

  private recordRestore(workspace: WorkspaceConfig, snapshot: WorkspaceSnapshot | null) {
    return attempt("workspace.restore.record", () =>
      this.ctx.storage.transaction(async (tx) => {
        const unsavedSince = await tx.get<number>("workspace:unsaved");

        if (!unsavedSince) return false;

        const restore: WorkspaceRestore = {
          restoredAt: Date.now(),
          unsavedSince,
          snapshot,
          ref: workspace.ref,
          branch: workspace.branch,
        };

        await tx.put("workspace:restored", restore);
        await tx.delete("workspace:unsaved");

        return true;
      }),
    ).pipe(
      Effect.tap((recorded) =>
        recorded
          ? Effect.logWarning({
              event: "workspace_restored_with_unsaved_changes",
              sandboxId: String(this.ctx.id),
              snapshotId: snapshot?.id ?? null,
            })
          : Effect.void,
      ),
    );
  }

  private installDependencies = Effect.fn("Sandbox.installDependencies")(function* (
    this: Sandbox,
    container: Container,
  ) {
    const started = Date.now();

    const workspace = yield* attempt("workspace.read", () =>
      this.ctx.storage.get<WorkspaceConfig>("workspace"),
    );

    if (!workspace) return undefined;

    const token = crypto.randomUUID();

    const setupOutbound = this.loopback.WorkspaceOutbound({
      props: { ...workspace, dependencyCacheToken: token, sandbox: String(this.ctx.id) },
    });

    const ordinaryOutbound = this.loopback.WorkspaceOutbound({
      props: { ...workspace, sandbox: String(this.ctx.id) },
    });

    return yield* Effect.acquireUseRelease(
      attempt("workspace.cache.enable", () => container.interceptAllOutboundHttp(setupOutbound)),
      () =>
        Effect.gen({ self: this }, function* () {
          const result = yield* this.execute(
            `DOLLY_DEPENDENCY_CACHE_TOKEN=${token} python3 /usr/local/lib/dolly-setup.py --once`,
            "/workspace/repo",
            900,
            container,
          );

          yield* Effect.logInfo({
            event: "workspace_dependencies_completed",
            sandboxId: String(this.ctx.id),
            elapsedMs: Date.now() - started,
            exitCode: result.exitCode,
          });

          if (result.exitCode === 0) return undefined;

          return {
            error: redact(
              result.stderr || result.stdout || `Setup exited ${result.exitCode}`,
            ).slice(-2000),
            // dolly-setup.py exits 2 when only the repository's .agents/setup failed.
            dependencies: result.exitCode === 2 ? ("installed" as const) : ("failed" as const),
          };
        }),
      () =>
        attempt("workspace.cache.disable", () =>
          container.interceptAllOutboundHttp(ordinaryOutbound),
        ).pipe(Effect.orDie),
    ).pipe(Effect.catchCause((cause) => Effect.succeed(setupFailure(cause))));
  });

  private startDependencySetup(container: Container) {
    if (this.dependencySetup) return;

    const controller = new AbortController();
    this.dependencyAbort = controller;

    // No foreground permit: checkout-ready tools must not queue behind installs
    // or cache publication. Retain ownership for cancellation and checkpoints.
    this.dependencySetup = Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const warning = yield* this.installDependencies(container).pipe(
          Effect.catchCause((cause) => Effect.succeed(setupFailure(cause))),
        );

        yield* warning
          ? this.setupStatus("warning", warning.error, warning.dependencies)
          : this.setupStatus("ready");
      }),
      { signal: controller.signal },
    ).catch(async (error) => {
      await Effect.runPromise(
        this.setupStatus("warning", exceptionDetails(error).message, "failed"),
      );
    });
    this.ctx.waitUntil(this.dependencySetup);
  }

  /** Persist intent before returning; tools join the same serialized prepare. */
  async warm(config: WorkspaceConfig, agent?: string) {
    const existing = await this.ctx.storage.get<WorkspaceConfig>("workspace");

    if (existing && JSON.stringify(existing) !== JSON.stringify(config))
      throw new OperationError({
        operation: "workspace.configure",
        message: "This conversation already owns a different workspace",
        details: null,
      });

    // After the checkout is known to be this object's: a refused workspace records nothing.
    await this.rememberAgent(agent);

    if (!existing) {
      await this.ctx.storage.put("workspace", config);
      this.initialized = false;
      await Effect.runPromise(this.setupStatus("queued"));
    }

    await this.ctx.storage.setAlarm(Date.now() + 1000);
    this.ctx.waitUntil(
      this.prepareSerialized(config).catch(async (error) => {
        await Effect.runPromise(this.setupStatus("failed", exceptionDetails(error).message));
      }),
    );

    return { queued: true };
  }

  async alarm() {
    const config = await this.ctx.storage.get<WorkspaceConfig>("workspace");

    if (config) {
      try {
        await this.prepareSerialized(config);
      } catch (error) {
        await Effect.runPromise(this.setupStatus("failed", exceptionDetails(error).message));
      }
    }
  }

  private prepareWorkspace = Effect.fn("Sandbox.prepareWorkspace")(function* (
    this: Sandbox,
    config: WorkspaceConfig,
  ) {
    const existing = yield* attempt("workspace.read", () =>
      this.ctx.storage.get<WorkspaceConfig>("workspace"),
    );

    if (existing && JSON.stringify(existing) !== JSON.stringify(config))
      return yield* new OperationError({
        operation: "workspace.configure",
        message: "This conversation already owns a different workspace",
        details: null,
      });

    if (!existing) {
      yield* attempt("workspace.configure", () => this.ctx.storage.put("workspace", config));
      this.initialized = false;
    }

    // Initialize first so a restarted container never uses a stale warm flag.
    const container = yield* this.container();

    const info = {
      repository: config.repository,
      branch: config.branch,
      ref: config.ref ?? "HEAD",
    };

    if (this.prepared) {
      const setup = yield* attempt("workspace.setup.read", () =>
        this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
      );

      // A live container can outlast its DO. The container-side lock/result
      // joins an existing installer rather than starting a second one.
      if (setup?.state === "installing") this.startDependencySetup(container);

      return {
        ...info,
        setup,
      };
    }

    yield* this.setupStatus("checkout");
    yield* this.checkout(config);
    yield* this.setupStatus("installing");
    this.prepared = true;
    this.startDependencySetup(container);

    return {
      ...info,
      setup: yield* attempt("workspace.setup.read", () =>
        this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
      ),
    };
  });

  /** `signal` can interrupt this operation alone; a restart interrupts every one. */
  private runWorkspaceOperation<A, E>(operation: Effect.Effect<A, E>, signal?: AbortSignal) {
    const controller = (this.setupAbort ??= new AbortController());
    this.setupOperations++;

    return Effect.runPromise(operation, {
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    }).finally(() => {
      this.setupOperations--;

      if (!this.setupOperations && this.setupAbort === controller) this.setupAbort = undefined;
    });
  }

  private prepareSerialized(config: WorkspaceConfig) {
    return this.runWorkspaceOperation(
      this.permit
        .withPermit(this.prepareWorkspace(config))
        .pipe(
          Effect.onError((cause) =>
            this.setupStatus("failed", redact(Cause.pretty(cause))).pipe(Effect.ignore),
          ),
        ),
    );
  }

  /**
   * Prepare for a repository tool. If a container replacement discarded unsaved
   * changes since the previous tool, the notice is returned exactly once.
   */
  async prepare(config: WorkspaceConfig, agent?: string) {
    const prepared = await this.prepareSerialized(config);

    // After the prepare succeeded: a refused workspace (another checkout's) records no host name.
    await this.rememberAgent(agent);

    const restored = await this.ctx.storage.transaction(async (tx) => {
      const restore = await tx.get<WorkspaceRestore>("workspace:restored");

      if (restore) await tx.delete("workspace:restored");

      return restore;
    });

    return { ...prepared, restored: restored ? restoreNotice(restored) : undefined };
  }

  /**
   * Keep the name of the Agent object that hosts this checkout's session, so the sandbox can ask it
   * for git guards. The first host to prepare the checkout names it and a later one never replaces
   * it: a child that shares its parent's checkout prepares the same sandbox from its own object,
   * and answering the parent's git from the child's borrowed App state would be someone else's
   * policy. One small put per sandbox object; the value is an object name and nothing else.
   */
  private async rememberAgent(agent: string | undefined) {
    if (!agent) return;

    const checkout = await this.storedCheckout();

    if (checkout.recorded) return;

    this.gitCheckout = { ...checkout, agent, recorded: true };
    await this.ctx.storage.put("workspace:agent", agent);
  }

  /**
   * The installation token a git request uses (see git-transport.ts): one repository, and read or
   * write ability. Answered from memory for the rest of the git operation, so a clone, fetch or
   * push costs the hosting object one call rather than one per HTTP request, and no pack byte
   * passes through any Durable Object.
   *
   * The repository always comes from this object's own stored checkout, never from the caller: a
   * token is only ever for the repository the container's git remote names. A read-only checkout
   * never receives a write token, whatever asks.
   */
  async gitGrant(input: GitGrantRequest): Promise<GitGrantResult> {
    const checkout = await this.storedCheckout();

    if (pinned(checkout, input.repository) || (input.write && checkout.readOnly))
      return { ok: false, code: "failed" };

    const scope = input.write ? "write" : "read";
    const now = Date.now();
    const cached = this.gitGrants.get(scope);

    if (
      cached &&
      now - cached.used <= this.gitGrantIdleMs &&
      now - cached.at <= this.gitGrantMaxMs
    ) {
      cached.used = now;

      return { ok: true, grant: { token: cached.token } };
    }

    this.gitGrants.delete(scope);

    const granted = await this.askHost(checkout, (host) => this.mintGrant(host, input));

    if (!granted.ok) return granted;

    this.gitGrants.set(scope, { token: granted.grant.token, at: now, used: now });

    return granted;
  }

  /**
   * The default branch the ref rule refuses, read for every receive-pack POST: a branch that
   * became the default after a token was cached must still be refused.
   */
  async gitFacts(input: GitFactsRequest): Promise<GitFactsResult> {
    const checkout = await this.storedCheckout();

    if (pinned(checkout, input.repository)) return { ok: false, code: "failed" };

    return this.askHost(checkout, (host) => this.mintFacts(host, input));
  }

  /**
   * The public-write policy, read only for a POST that carries ref updates: the destination's
   * visibility as it is now, and the repositories the App can reach.
   */
  async gitPolicy(input: GitFactsRequest): Promise<GitPolicyResult> {
    const checkout = await this.storedCheckout();

    if (pinned(checkout, input.repository)) return { ok: false, code: "failed" };

    return this.askHost(checkout, (host) => this.mintPolicy(host, input));
  }

  /**
   * Ask the object that hosts this checkout's session, and `owner` when that one cannot answer: a
   * session object borrows the App state, which can be unavailable, and `owner` holds it — with the
   * same allowlist, the same guards and the same repository. So a host that cannot answer costs one
   * more call, never a git operation that worked before this change. The answer itself is returned
   * as it came: a refusal (a revoked account, a signing failure) is not a failure to ask.
   */
  private async askHost<T extends { ok: true } | GitRefusal>(
    checkout: { agent: string },
    ask: (agent: string) => Promise<T>,
  ): Promise<T> {
    const answer = await ask(checkout.agent);

    if (answer.ok || checkout.agent === "owner") return answer;

    console.error("git_guard_host_unavailable", { host: checkout.agent, code: answer.code });

    return ask("owner");
  }

  /** One guard RPC to `agent`: the object that owns the App state, and nothing else. */
  private async mintGrant(agent: string, input: GitGrantRequest): Promise<GitGrantResult> {
    return this.guardAnswer<GitGrantResult>("git_grant_failed", agent, async (stub) =>
      stub.gitGrant(input),
    );
  }

  private async mintFacts(agent: string, input: GitFactsRequest): Promise<GitFactsResult> {
    return this.guardAnswer<GitFactsResult>("git_facts_failed", agent, async (stub) =>
      stub.gitFacts(input),
    );
  }

  private async mintPolicy(agent: string, input: GitFactsRequest): Promise<GitPolicyResult> {
    return this.guardAnswer<GitPolicyResult>("git_policy_failed", agent, async (stub) =>
      stub.gitPolicy(input),
    );
  }

  /** Run one guard RPC, answering a failed call as a refusal rather than a rejected RPC. */
  private async guardAnswer<A extends { ok: boolean }>(
    event: string,
    agent: string,
    ask: (stub: DurableObjectStub<Agent>) => Promise<A>,
  ): Promise<A | GitRefusal> {
    try {
      return await ask(this.env.AGENT.getByName(agent));
    } catch (error) {
      console.error(event, { host: agent, ...exceptionDetails(error) });

      return { ok: false, code: "failed" };
    }
  }

  /**
   * The host object's name, this checkout's repository and whether it is read-only, from this
   * object's own storage, read once per sandbox object (a token is then answered from memory).
   * `owner` when nothing was recorded, which is every checkout made before git guards existed:
   * today's behaviour exactly.
   */
  private async storedCheckout() {
    if (this.gitCheckout?.repository !== undefined) return this.gitCheckout;

    const [agent, workspace] = await Promise.all([
      this.ctx.storage.get<string>("workspace:agent"),
      this.ctx.storage.get<WorkspaceConfig>("workspace"),
    ]);

    this.gitCheckout = {
      agent: this.gitCheckout?.recorded
        ? this.gitCheckout.agent
        : (agent ?? this.gitCheckout?.agent ?? "owner"),
      repository: this.gitCheckout?.repository ?? workspace?.repository,
      readOnly: workspace?.readOnly === true,
      recorded: this.gitCheckout?.recorded ?? agent !== undefined,
    };

    return this.gitCheckout;
  }

  /**
   * {@link prepare} for the Agent's tools: an {@link OperationError} (a checkout that failed, another
   * workspace, no Container) resolves as `{ failure }` rather than rejecting, because workerd logs
   * every rejected Durable Object RPC as an uncaught exception. The Agent rethrows it as the tool's
   * error. Anything else, such as a timeout, still rejects.
   */
  async prepareSettled(
    config: WorkspaceConfig,
    agent?: string,
  ): Promise<
    | { readonly prepared: Awaited<ReturnType<Sandbox["prepare"]>> }
    | {
        readonly failure: {
          readonly operation: string;
          readonly message: string;
          readonly details: unknown;
        };
      }
  > {
    try {
      return { prepared: await this.prepare(config, agent) };
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;

      return {
        failure: { operation: error.operation, message: error.message, details: error.details },
      };
    }
  }

  async waitForDependencies() {
    const config = await this.ctx.storage.get<WorkspaceConfig>("workspace");

    if (!config)
      throw new OperationError({
        operation: "workspace.dependencies.wait",
        message: "No repository is configured",
        details: null,
      });

    await this.prepareSerialized(config);
    await this.dependencySetup;

    const setup = await this.ctx.storage.get<WorkspaceSetup>("workspace:setup");

    if (!setup)
      throw new OperationError({
        operation: "workspace.dependencies.wait",
        message: "Workspace setup status is missing",
        details: null,
      });

    return setup;
  }

  /**
   * Run a command in the workspace. `env` adds variables such as the agent's git identity; it cannot
   * override the fixed git and TLS settings. Each stream's result is its last 32 KiB. A command that
   * reaches its timeout is stopped and returns its output so far with `timedOut`; one cancelled
   * through {@link cancel} is stopped and rejects. Callers that cancel should use
   * {@link runUntilCancelled}, which reports the cancellation as a value.
   */
  async run(
    command: string,
    env: Readonly<Record<string, string>> = {},
    options: RunOptions = {},
  ): Promise<RunResult> {
    const outcome = await this.runUntilCancelled(command, env, options);

    if (isRunCancelled(outcome))
      throw new OperationError({
        operation: "sandbox.run",
        message: RUN_CANCELLED_MESSAGE,
        details: null,
      });

    return outcome;
  }

  /**
   * {@link run}, except that a command cancelled through {@link cancel} resolves `{ cancelled: true }`
   * instead of rejecting. workerd logs every rejected Durable Object RPC as an uncaught exception, so
   * an expected stop must cross the RPC boundary as a value; `runCancellable` turns it back into the
   * caller's rejection. Real failures still reject.
   */
  runUntilCancelled(
    command: string,
    env: Readonly<Record<string, string>> = {},
    options: RunOptions = {},
  ): Promise<RunResult | RunCancelled> {
    const timeout = commandTimeout(options.timeout ?? 60);

    return this.cancellableCommand(options, (cwd, streamed) =>
      this.execute(command, cwd, timeout, undefined, env, streamed).pipe(
        Effect.catchTag("TimeoutError", () =>
          Effect.succeed<RunResult>({
            stdout: streamed.stdout.text(),
            stderr: streamed.stderr.text(),
            exitCode: SHELL_TIMEOUT_EXIT_CODE,
            timedOut: true,
          }),
        ),
      ),
    );
  }

  /**
   * The shell tool's command. Unlike {@link runUntilCancelled}, a command that reaches its timeout
   * moves to the background instead of being stopped, and `background` starts it there: it keeps
   * running (up to SHELL_JOB_MAX_SECONDS) with its output in files, and {@link shellJobStatus}
   * follows it. A background command does not hold the sandbox, so other tools run meanwhile.
   */
  shell(
    command: string,
    env: Readonly<Record<string, string>> = {},
    options: ShellOptions = {},
  ): Promise<ShellOutcome | RunCancelled> {
    const timeout = commandTimeout(options.timeout ?? 60);
    const { executionId } = options;
    const detachable: Detachable = { detach: new AbortController() };

    if (executionId && !options.background) this.detachable.set(executionId, detachable);

    return this.cancellableCommand<ShellOutcome>(options, (cwd, streamed) =>
      options.background
        ? this.backgroundJob(command, cwd, env)
        : this.foregroundJob(command, cwd, timeout, env, streamed, detachable),
    ).finally(() => {
      if (executionId && this.detachable.get(executionId) === detachable)
        this.detachable.delete(executionId);
    });
  }

  /**
   * Move a foreground {@link shell} command started with this `executionId` to the background
   * now, as if it had reached its timeout: it keeps running and the call returns its job. One
   * still starting moves as soon as it starts. Nothing moves while {@link SHELL_JOB_LIMIT}
   * commands already run in the background: the command keeps running in the foreground. Returns
   * whether it will move.
   */
  detach(executionId: string): Promise<boolean> {
    const command = this.detachable.get(executionId);

    if (!command) return Promise.resolve(false);

    return Effect.runPromise(
      this.runningJobs().pipe(
        Effect.map((jobs) => {
          if (jobs >= SHELL_JOB_LIMIT) return false;
          command.detach.abort();

          return true;
        }),
        Effect.orElseSucceed(() => false),
      ),
    );
  }

  /** Run a command under the permit in the prepared workspace, stoppable through {@link cancel}. */
  private cancellableCommand<A>(
    options: RunOptions,
    run: (cwd: string, streamed: StreamedOutput) => Effect.Effect<A, unknown>,
  ): Promise<A | RunCancelled> {
    const streamed: StreamedOutput = {
      stdout: new OutputTail(SHELL_OUTPUT_LIMIT),
      stderr: new OutputTail(SHELL_OUTPUT_LIMIT),
      relay: options.onOutput ? new OutputRelay(options.onOutput) : undefined,
    };

    const cancel = new AbortController();
    const { executionId } = options;

    if (executionId && this.earlyCancels.delete(executionId)) cancel.abort();
    else if (executionId) this.executions.set(executionId, cancel);

    const operation = this.permit.withPermit(
      Effect.gen({ self: this }, function* () {
        const workspace = yield* attempt("workspace.read", () =>
          this.ctx.storage.get<WorkspaceConfig>("workspace"),
        );

        if (workspace) {
          yield* this.prepareWorkspace(workspace);
          yield* this.markUnsaved();
        }

        yield* this.syncAttachments();

        return yield* run(workspace ? "/workspace/repo" : "/workspace", streamed);
      }),
    );

    const result: Promise<A | RunCancelled> = this.runWorkspaceOperation(operation, cancel.signal);

    return result
      .catch(() => (cancel.signal.aborted ? RUN_CANCELLED : result))
      .finally(async () => {
        if (executionId && this.executions.get(executionId) === cancel)
          this.executions.delete(executionId);

        // Live output must reach the caller before the result does.
        await streamed.relay?.close();
      });
  }

  /** Write the job supervisor once per container: a container restored from a snapshot may predate it. */
  private installJobSupervisor(container: Container) {
    if (this.jobSupervisorInstalled) return Effect.void;

    return Effect.acquireUseRelease(
      attempt("sandbox.job.install", (signal) =>
        container.exec(
          [
            "sh",
            "-c",
            `mkdir -p ${SHELL_JOB_DIRECTORY} && printf %s "$DOLLY_JOB_SUPERVISOR" > ${JOB_SUPERVISOR}.tmp && mv ${JOB_SUPERVISOR}.tmp ${JOB_SUPERVISOR}`,
          ],
          { cwd: "/workspace", signal, env: { DOLLY_JOB_SUPERVISOR: jobSupervisor } },
        ),
      ),
      (process) =>
        Effect.all(
          {
            stderr: readBounded(process.stderr, { limit: 4096 }),
            exitCode: attempt("sandbox.job.install.exit", () => process.exitCode),
          },
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap(({ stderr, exitCode }) =>
            exitCode === 0
              ? Effect.sync(() => {
                  this.jobSupervisorInstalled = true;
                })
              : Effect.fail(
                  new OperationError({
                    operation: "sandbox.job.install",
                    message: `Could not install the job supervisor (exit ${exitCode}): ${stderr.trim()}`,
                    details: null,
                  }),
                ),
          ),
        ),
      (process) => Effect.try(() => process.kill(9)).pipe(Effect.ignore),
    ).pipe(Effect.timeout("30 seconds"));
  }

  private spawnJob(
    container: Container,
    id: string,
    command: string,
    cwd: string,
    env: Readonly<Record<string, string>>,
    background: boolean,
  ) {
    return attempt("sandbox.exec", (signal) =>
      container.exec(
        [
          "python3",
          "-I",
          JOB_SUPERVISOR,
          "run",
          `${SHELL_JOB_DIRECTORY}/${id}`,
          String(SHELL_JOB_MAX_SECONDS),
        ],
        // A background job writes only to files: nobody reads its pipes.
        background
          ? { cwd, signal, env: commandEnv(env, command), stdout: "ignore", stderr: "ignore" }
          : { cwd, signal, env: commandEnv(env, command) },
      ),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          this.lastActivity = Date.now();
        }),
      ),
    );
  }

  /** Delete a job's directory without waiting: a failure only leaves files job.py prunes later. */
  private removeJobFiles(container: Container, id: string) {
    this.ctx.waitUntil(
      Effect.runPromise(
        attempt("sandbox.job.remove", async () => {
          const process = await container.exec(["rm", "-rf", `${SHELL_JOB_DIRECTORY}/${id}`], {
            cwd: "/workspace",
          });

          await process.exitCode;
        }).pipe(Effect.timeout("15 seconds"), Effect.ignore),
      ),
    );
  }

  /** Keep a background supervisor's handle while it runs, and remember the job. */
  private adoptJob = Effect.fn("Sandbox.adoptJob")(function* (
    this: Sandbox,
    id: string,
    command: string,
    process: ExecProcess,
    startedAt: number,
  ) {
    this.jobProcesses.set(id, process);

    const forget = () => {
      if (this.jobProcesses.get(id) === process) this.jobProcesses.delete(id);
    };

    void process.exitCode.then(forget, forget);

    const record: ShellJobRecord = { id, command, startedAt };
    yield* attempt("sandbox.job.record", () =>
      this.ctx.storage.put(`${JOB_RECORD_PREFIX}${id}`, record),
    );
    yield* this.pruneJobRecords();
  });

  private foregroundJob = Effect.fn("Sandbox.foregroundJob")(function* (
    this: Sandbox,
    command: string,
    cwd: string,
    timeout: number,
    env: Readonly<Record<string, string>>,
    streamed: StreamedOutput,
    detachable?: Detachable,
  ) {
    const container = yield* this.container();
    yield* this.installJobSupervisor(container);
    const id = newShellJobId();
    const startedAt = Date.now();
    let exited = false;
    let detached = false;

    return yield* Effect.acquireUseRelease(
      this.spawnJob(container, id, command, cwd, env, false),
      (process) =>
        Effect.gen({ self: this }, function* () {
          const running = Effect.raceFirst(
            Effect.all(
              {
                stdout: drainStream(process.stdout, streamed.stdout, streamed.relay).pipe(
                  Effect.map(() => streamed.stdout.text()),
                ),
                stderr: drainStream(process.stderr, streamed.stderr, streamed.relay).pipe(
                  Effect.map(() => streamed.stderr.text()),
                ),
                exitCode: attempt("sandbox.exit", () => process.exitCode).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      exited = true;
                    }),
                  ),
                ),
              },
              { concurrency: "unbounded" },
            ),
            // Never completes: keeps the container alive for as long as the command runs.
            this.heartbeat(container),
          ).pipe(Effect.timeoutOption(`${timeout} seconds`));

          // A detach (the owner's message interrupted the turn) moves it on now, as a timeout would.
          const finished = yield* detachable
            ? running.pipe(Effect.raceFirst(whenDetached(detachable.detach.signal)))
            : running;

          if (Option.isSome(finished)) return finished.value;

          const sofar = { stdout: streamed.stdout.text(), stderr: streamed.stderr.text() };

          // Too many already run in the background: stop this one, as before jobs existed.
          if ((yield* this.runningJobs()) >= SHELL_JOB_LIMIT)
            return {
              ...sofar,
              exitCode: SHELL_TIMEOUT_EXIT_CODE,
              timedOut: true as const,
              note: `Stopped at its timeout: ${SHELL_JOB_LIMIT} commands already run in the background (shell_jobs list).`,
            };

          detached = true;
          yield* this.adoptJob(id, command, process, startedAt);

          const started: ShellJobStarted = {
            ...sofar,
            exitCode: null,
            background: {
              id,
              movedAfterSeconds: detachable?.detach.signal.aborted
                ? Math.round((Date.now() - startedAt) / 1000)
                : timeout,
              outputFiles: shellJobFiles(id),
            },
          };

          return started;
        }),
      (process) =>
        detached
          ? // SIGUSR1: the supervisor stops forwarding output to this call and keeps it in files.
            // If the command ended meanwhile, its outcome is still in its directory for the waiter.
            Effect.try(() => process.kill(10)).pipe(Effect.ignore)
          : (exited ? Effect.void : terminate(process)).pipe(
              // A foreground result was delivered (or the call stopped): nobody needs its files.
              Effect.andThen(Effect.sync(() => this.removeJobFiles(container, id))),
            ),
    );
  });

  private backgroundJob = Effect.fn("Sandbox.backgroundJob")(function* (
    this: Sandbox,
    command: string,
    cwd: string,
    env: Readonly<Record<string, string>>,
  ) {
    if ((yield* this.runningJobs()) >= SHELL_JOB_LIMIT)
      return guidance(
        "shell_jobs_busy",
        `${SHELL_JOB_LIMIT} commands already run in the background: wait for one to finish (you will be told) or stop one with shell_jobs.`,
      );

    const container = yield* this.container();
    yield* this.installJobSupervisor(container);
    const id = newShellJobId();
    const startedAt = Date.now();
    const process = yield* this.spawnJob(container, id, command, cwd, env, true);
    yield* this.adoptJob(id, command, process, startedAt);

    const started: ShellJobStarted = {
      stdout: "",
      stderr: "",
      exitCode: null,
      background: { id, outputFiles: shellJobFiles(id) },
    };

    return started;
  });

  /** Run job.py with an action, never through a login shell: it must be quick and quiet. */
  private jobCommand = Effect.fn("Sandbox.jobCommand")(function* (
    this: Sandbox,
    container: Container,
    args: readonly string[],
  ) {
    return yield* Effect.acquireUseRelease(
      attempt("sandbox.job.exec", (signal) =>
        container.exec(["python3", "-I", JOB_SUPERVISOR, ...args], { cwd: "/workspace", signal }),
      ),
      (process) =>
        Effect.all(
          {
            stdout: readBounded(process.stdout, { limit: SHELL_JOB_STATUS_MAX_BYTES }),
            stderr: readBounded(process.stderr, { limit: 4096 }),
            exitCode: attempt("sandbox.job.exit", () => process.exitCode),
          },
          { concurrency: "unbounded" },
        ),
      (process) => Effect.try(() => process.kill(9)).pipe(Effect.ignore),
    ).pipe(Effect.timeout("15 seconds"));
  });

  private jobRecords() {
    return attempt("sandbox.job.records", () =>
      this.ctx.storage.list<ShellJobRecord>({ prefix: JOB_RECORD_PREFIX }),
    ).pipe(
      Effect.map((records) => [...records.values()].sort((a, b) => b.startedAt - a.startedAt)),
    );
  }

  /** Forget the oldest finished jobs past JOB_RECORDS_KEPT; job.py prunes their files. */
  private pruneJobRecords() {
    return this.jobRecords().pipe(
      Effect.flatMap((records) => {
        const old = records
          .filter((record) => record.outcome)
          .slice(JOB_RECORDS_KEPT)
          .map((record) => `${JOB_RECORD_PREFIX}${record.id}`);

        return old.length
          ? attempt("sandbox.job.prune", () => this.ctx.storage.delete(old))
          : Effect.void;
      }),
    );
  }

  /** The container if it is running: job reads never start one, since a stopped one lost its jobs. */
  private liveContainer() {
    const container = this.ctx.container;

    // Not this.initialized: a recreated Durable Object starts without it, while the container
    // (and the jobs in it) may have kept running.
    return container?.running ? container : undefined;
  }

  /** Background commands still running, checked in the container. */
  private runningJobs = Effect.fn("Sandbox.runningJobs")(function* (this: Sandbox) {
    let running = 0;

    for (const record of yield* this.jobRecords())
      if (!record.outcome && (yield* this.probeJob(record)).state === "running") running++;

    return running;
  });

  /**
   * A job's state and the end of its output, read in the container. Never starts a container: a
   * stopped one lost its jobs. While a job runs this registers activity, so the container is not
   * stopped as idle under it; the first look at a finished one records its outcome.
   */
  private probeJob = Effect.fn("Sandbox.probeJob")(function* (
    this: Sandbox,
    record: ShellJobRecord,
  ) {
    const base = {
      id: record.id,
      command: record.command,
      startedAt: record.startedAt,
      outputFiles: shellJobFiles(record.id),
    };

    const container = this.liveContainer();
    let status: ShellJobStatus = { ...base, ...record.outcome, state: "lost" };

    if (container) {
      const result = yield* this.jobCommand(container, [
        "status",
        `${SHELL_JOB_DIRECTORY}/${record.id}`,
        String(SHELL_JOB_TAIL_BYTES),
      ]).pipe(Effect.option);

      const reported = Option.flatMap(result, (output) =>
        output.exitCode === 0 ? decodeJobReport(output.stdout) : Option.none(),
      );

      if (Option.isSome(reported)) {
        const { state, ...rest } = reported.value;

        status =
          state === "missing"
            ? // Its supervisor may not have written anything yet.
              { ...base, state: Date.now() - record.startedAt < 10_000 ? "running" : "lost" }
            : { ...base, ...rest, startedAt: rest.startedAt ?? record.startedAt, state };
      } else if (record.outcome) status = { ...base, ...record.outcome };
    }

    if (status.state === "running") {
      if (container && Date.now() - this.lastActivity >= KEEPALIVE_MS) yield* this.touch(container);
    } else if (!record.outcome) {
      const outcome = {
        state: status.state,
        exitCode: status.exitCode,
        timedOut: status.timedOut,
        stopped: status.stopped ?? record.stopped,
        finishedAt: status.finishedAt ?? Date.now(),
      };

      yield* attempt("sandbox.job.record", () =>
        this.ctx.storage.put(`${JOB_RECORD_PREFIX}${record.id}`, { ...record, outcome }),
      );

      // It may have changed files after the last turn-end save.
      if (status.state === "exited" && this.prepared) yield* this.markUnsaved();
    }

    return { ...status, stopped: status.stopped ?? record.stopped };
  });

  /** A background command's state and the end of its output; `unknown` for an id it never started. */
  shellJobStatus(id: string): Promise<ShellJobStatus> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const record = yield* attempt("sandbox.job.record", () =>
          this.ctx.storage.get<ShellJobRecord>(`${JOB_RECORD_PREFIX}${id}`),
        );

        if (!record) return { id, command: "", state: "unknown" as const };

        return yield* this.probeJob(record);
      }),
    );
  }

  /** This sandbox's background commands, newest first, without their output. */
  shellJobs() {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const jobs = [];

        for (const record of yield* this.jobRecords()) {
          const status: ShellJobStatus = record.outcome
            ? {
                id: record.id,
                command: record.command,
                startedAt: record.startedAt,
                ...record.outcome,
                stopped: record.outcome.stopped ?? record.stopped,
              }
            : yield* this.probeJob(record);

          const { stdout: _stdout, stderr: _stderr, ...summary } = status;
          jobs.push(summary);
        }

        return { jobs };
      }),
    );
  }

  /** Stop a background command (TERM to its process group, then KILL) and report how it ended. */
  shellJobStop(id: string): Promise<ShellJobStatus | ReturnType<typeof guidance>> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const key = `${JOB_RECORD_PREFIX}${id}`;

        const record = yield* attempt("sandbox.job.record", () =>
          this.ctx.storage.get<ShellJobRecord>(key),
        );

        if (!record) return guidance("not_found", `No background command ${id} in this sandbox`);

        const container = this.liveContainer();

        if (record.outcome || !container) return yield* this.probeJob(record);

        const stopping = { ...record, stopped: true };
        yield* attempt("sandbox.job.record", () => this.ctx.storage.put(key, stopping));
        yield* this.jobCommand(container, ["stop", `${SHELL_JOB_DIRECTORY}/${id}`]);

        // The supervisor escalates to KILL after a second; give it a little more.
        let status = yield* this.probeJob(stopping);

        for (let tries = 0; status.state === "running" && tries < 10; tries++) {
          yield* Effect.sleep("500 millis");
          status = yield* this.probeJob(stopping);
        }

        return status;
      }),
    );
  }

  /**
   * Stop a {@link run} started with this `executionId`: its process group gets TERM, then KILL, and
   * the run rejects. Returns whether such a run was still in progress.
   */
  cancel(executionId: string) {
    const execution = this.executions.get(executionId);

    if (execution) {
      execution.abort();

      return true;
    }

    // The cancel can overtake its run's own RPC: remember it briefly so that run never starts.
    const now = Date.now();

    for (const [id, at] of this.earlyCancels) if (now - at > 60_000) this.earlyCancels.delete(id);
    this.earlyCancels.set(executionId, now);

    return false;
  }

  /** The running container's filesystem, with native Linux semantics. */
  private files = Effect.fn("Sandbox.files")(function* (this: Sandbox) {
    const files: FileSystem = new Files(yield* this.container());

    return files;
  });

  /** Run a file operation in the prepared workspace, as shell commands are. */
  private fileOperation<A>(
    operation: (files: FileSystem) => Effect.Effect<A, OperationError>,
    writes = false,
  ) {
    return this.runWorkspaceOperation(
      this.permit.withPermit(
        Effect.gen({ self: this }, function* () {
          const workspace = yield* attempt("workspace.read", () =>
            this.ctx.storage.get<WorkspaceConfig>("workspace"),
          );

          if (workspace) yield* this.prepareWorkspace(workspace);

          if (workspace && writes) yield* this.markUnsaved();

          yield* this.syncAttachments();

          const files = yield* this.files();

          return yield* operation(files).pipe(Effect.timeout("60 seconds"));
        }),
      ),
    );
  }

  /**
   * Record files attached to a prompt for this sandbox to write (files.ts). Never starts the
   * container: they are written before the next command or file operation.
   */
  async stageAttachments(files: readonly StagedFile[]) {
    const valid = files.filter((file) => isStagedFile(file));

    await this.ctx.storage.transaction(async (tx) => {
      const staged = (await tx.get<StagedFile[]>(ATTACHMENTS_KEY)) ?? [];
      const paths = new Set(valid.map((file) => file.path));

      await tx.put(
        ATTACHMENTS_KEY,
        [...staged.filter((file) => !paths.has(file.path)), ...valid].slice(-MAX_STAGED_FILES),
      );
    });
    this.attachmentsGeneration += 1;
    this.attachmentsSynced = false;

    return { staged: valid.length };
  }

  /**
   * Write each staged attachment that this container doesn't have yet (missing, or not its size),
   * streaming it from R2. Runs under the permit before commands and file operations, so a file
   * attached while the container was stopped is there when the agent first looks. The container is
   * initialized first: a replacement one clears `attachmentsSynced`, so it is checked again.
   * Failures are logged, not thrown, and one file's failure doesn't stop the others: the owner's
   * command still runs, and the next one tries again.
   */
  private syncAttachments() {
    return Effect.gen({ self: this }, function* () {
      // Before the read, so a file staged at any point after it (even while a stopped container
      // starts below) keeps the sandbox from being marked synced with this older list.
      const generation = this.attachmentsGeneration;

      const staged = yield* attempt("sandbox.attachments.read", () =>
        this.ctx.storage.get<StagedFile[]>(ATTACHMENTS_KEY),
      );

      if (!staged?.length) return;

      const files = yield* this.files();

      if (this.attachmentsSynced) return;

      let complete = true;

      for (const file of staged) {
        if (!isStagedFile(file)) continue;

        const written = yield* this.writeAttachment(files, file).pipe(
          Effect.catch((error) =>
            Effect.logWarning({
              event: "sandbox_attachment_failed",
              sandboxId: String(this.ctx.id),
              path: file.path,
              error: redact(exceptionDetails(error).message),
            }).pipe(Effect.as(false)),
          ),
        );

        complete &&= written;
      }

      // A file staged meanwhile was not in this list: leave it for the next operation.
      if (complete && generation === this.attachmentsGeneration) this.attachmentsSynced = true;
    }).pipe(
      Effect.timeout("120 seconds"),
      // Errors only: a cancelled command's interruption still stops it.
      Effect.catch((error) =>
        Effect.logWarning({
          event: "sandbox_attachments_failed",
          sandboxId: String(this.ctx.id),
          error: redact(exceptionDetails(error).message),
        }),
      ),
    );
  }

  /** Write one staged attachment unless it is already there; false when it can't be. */
  private writeAttachment = Effect.fn("Sandbox.writeAttachment")(function* (
    this: Sandbox,
    files: FileSystem,
    file: StagedFile,
  ) {
    const written = yield* attempt("sandbox.attachments.stat", (signal) =>
      statIfPresent(files, file.path, signal),
    );

    if (written?.type === "file" && written.size === BigInt(file.size)) return true;

    const object = yield* attempt("sandbox.attachments.get", () =>
      this.env.SCREENSHOTS.get(file.key),
    );

    // Stored copies expire with the bucket's lifecycle; a snapshot may still hold the file.
    if (!object) {
      yield* Effect.logWarning({
        event: "sandbox_attachment_missing",
        sandboxId: String(this.ctx.id),
        path: file.path,
      });

      return true;
    }

    yield* attempt("sandbox.attachments.mkdir", (signal) =>
      files.mkdir(file.path.slice(0, file.path.lastIndexOf("/")), { recursive: true, signal }),
    );
    yield* attempt("sandbox.attachments.write", (signal) =>
      files.writeFile(file.path, object.body, { signal }),
    );

    return true;
  });

  /** Read a line window (default: the first 2,000 lines or 50 KiB), noting how to continue. */
  readFile(path: string, range: FileRange = {}) {
    return this.fileOperation((files) =>
      attempt("sandbox.file.open", (signal) => files.readFile(path, { signal })).pipe(
        Effect.flatMap((response) => readWindow(response.body, range)),
      ),
    );
  }

  /** Create or replace a UTF-8 file, creating missing parent directories. */
  writeFile(path: string, content: string) {
    return this.fileOperation((files) => fileResult(writeChange(files, path, content)), true);
  }

  /** Replace an exact, unambiguous string in an existing UTF-8 file. */
  editFile(path: string, edit: Edit) {
    return this.fileOperation((files) => fileResult(editChange(files, path, edit)), true);
  }

  /**
   * Run the git proxy's scan of a push (see pushScanScript) beside the command that holds the
   * permit: that command is the `git push` waiting on the proxy, so taking the permit would
   * deadlock. The scan only reads the repository. Any failure is returned as exit code -1.
   */
  scanPush(script: string): Promise<{ exitCode: number; stdout: string }> {
    const container = this.ctx.container;

    if (!container?.running) return Promise.resolve({ exitCode: -1, stdout: "" });

    return Effect.runPromise(
      this.execute(script, "/workspace/repo", 60, container).pipe(
        Effect.map((result) => ({ exitCode: result.exitCode, stdout: result.stdout })),
        Effect.catchCause(() => Effect.succeed({ exitCode: -1, stdout: "" })),
      ),
    );
  }

  /** Read only the ready active checkout; never start a container just to build a prompt. */
  skills() {
    if (!this.prepared || !this.ctx.container?.running)
      return Promise.resolve({ status: "unavailable" as const });

    return Effect.runPromise(
      this.permit.withPermit(
        Effect.gen({ self: this }, function* () {
          const container = this.ctx.container;

          if (!this.prepared || !container?.running) return { status: "unavailable" as const };

          const result = yield* this.execute(
            `python3 -I -c ${shellQuote(skillsInventory)} /workspace/repo`,
            "/workspace/repo",
            10,
            container,
          );

          if (result.exitCode !== 0) return { status: "unavailable" as const };

          return { status: "ready" as const, inventory: result.stdout };
        }),
      ),
    );
  }

  /** Deliberately ephemeral: an evicted DO cannot re-authorize an old server. */
  private livePreview(token?: string) {
    const preview = this.preview;

    return preview &&
      !preview.exited &&
      preview.expiresAt > Date.now() &&
      this.ctx.container?.running &&
      (token === undefined || token === preview.token)
      ? preview
      : undefined;
  }

  /** Whether anything answers HTTP on the port; any status counts. Never starts a container. */
  private async previewAnswers(port: number) {
    const container = this.ctx.container;

    if (!container?.running) return false;

    try {
      const response = await container.getTcpPort(port).fetch("http://localhost/", {
        signal: AbortSignal.timeout(1000),
      });

      await response.body?.cancel();

      return true;
    } catch {
      return false;
    }
  }

  private async previewLogs() {
    if (!this.ctx.container?.running) return "";

    try {
      const response = await new Files(this.ctx.container).readFile(PREVIEW_LOG, {
        signal: AbortSignal.timeout(5000),
      });

      const tail = new OutputTail(32_768);
      await Effect.runPromise(drainStream(response.body, tail).pipe(Effect.timeout("5 seconds")));

      return redact(tail.text());
    } catch {
      // No log exists before the first preview.
      return "";
    }
  }

  /** Explain a missing preview: expired, stopped, exited or lost to a sandbox restart. */
  private async previewUnavailableMessage() {
    return previewUnavailable(await this.ctx.storage.get<PreviewRecord>(PREVIEW_RECORD_KEY));
  }

  private async endPreview(preview: RunningPreview, ended: PreviewEnd) {
    // An expired preview's supervisor stopped itself; "expired" is the better explanation.
    if (preview.expiresAt <= Date.now()) return;
    const record = await this.ctx.storage.get<PreviewRecord>(PREVIEW_RECORD_KEY);

    if (record?.startedAt !== preview.startedAt || record.ended) return;
    await this.ctx.storage.put(PREVIEW_RECORD_KEY, { ...record, ended, endedAt: Date.now() });
  }

  private async stopPreviewProcess(ended: PreviewEnd = "stopped") {
    const preview = this.preview;
    this.preview = undefined; // Revoke before waiting for process cleanup.

    if (!preview) return;
    // Record first so callers racing the kill see why, but never let a failed write skip it.
    const recorded = this.endPreview(preview, ended);
    void recorded.catch(() => {});

    try {
      if (!preview.exited) {
        preview.process.kill(15);
        await preview.process.exitCode;
      }
    } catch (error) {
      // A stopped/replaced container has already disposed of this process.
      if (this.ctx.container?.running) throw error;
    }

    await recorded;
  }

  previewStart(command: string, port: number) {
    Schema.decodeUnknownSync(PreviewPort)(port);

    if (!command.trim() || command.length > 8192) throw new Error("Invalid preview command");

    return Effect.runPromise(
      this.permit.withPermit(
        attempt("preview.start", async () => {
          if (this.livePreview())
            return guidance("preview_running", "A preview is already running; stop it first");
          await this.stopPreviewProcess();
          const container = await Effect.runPromise(this.container());

          // Do not accidentally publish an unrelated service already on this port.
          if (await this.previewAnswers(port))
            throw new Error("Preview port is already in use; choose another port");
          const workspace = await this.ctx.storage.get("workspace");

          // Restored containers may predate image-provided runtime directories.
          // Keep this outside the checkout and use the current Worker's supervisor.
          const files = new Files(container);
          await files.mkdir(PREVIEW_DIRECTORY, { recursive: true });
          await files.writeFile(PREVIEW_SUPERVISOR, previewSupervisor);

          const process = await container.exec(
            ["python3", PREVIEW_SUPERVISOR, String(PREVIEW_TTL_MS / 1000), PREVIEW_LOG],
            {
              cwd: workspace ? "/workspace/repo" : "/workspace",
              stdout: "ignore",
              stderr: "ignore",
              env: {
                DOLLY_COMMAND: command,
                NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt",
                SSL_CERT_FILE: "/etc/cloudflare/certs/cloudflare-containers-ca.crt",
              },
            },
          );

          const startedAt = Date.now();

          const preview: RunningPreview = {
            process,
            token: crypto.randomUUID(),
            port,
            startedAt,
            expiresAt: startedAt + PREVIEW_TTL_MS,
            exited: false,
            ready: false,
            tickets: new Map(),
            socketFailures: new Map(),
          };

          this.preview = preview;

          const exited = () => {
            preview.exited = true;

            if (this.preview === preview)
              void this.endPreview(preview, preview.ready ? "exited" : "failed").catch(() => {});
          };

          void process.exitCode.then(exited, exited);

          try {
            await this.ctx.storage.put(PREVIEW_RECORD_KEY, {
              port,
              startedAt,
              expiresAt: preview.expiresAt,
            } satisfies PreviewRecord);
            const deadline = Date.now() + PREVIEW_START_WAIT_MS;

            while (!preview.exited && Date.now() < deadline) {
              if (await this.previewAnswers(port)) {
                preview.ready = true;

                return { ready: true, state: "ready", port, expiresAt: preview.expiresAt };
              }

              await scheduler.wait(250);
            }

            const logs = await this.previewLogs();

            if (!preview.exited) {
              // Slow servers (large monorepos) keep starting; status and screenshot pick them up.
              const hints = readinessHints(logs, port);

              return {
                ready: false,
                state: "starting",
                port,
                expiresAt: preview.expiresAt,
                message:
                  `The dev server is still running but has not answered on port ${port} after ${PREVIEW_START_WAIT_MS / 1000} seconds, so it was left starting. ` +
                  `Call preview status until ready is true, or call screenshot, which waits up to ${PREVIEW_SCREENSHOT_WAIT_MS / 1000} more seconds for it.` +
                  (hints.length ? ` Also: ${hints.join("; ")}.` : ""),
                logTail: logTail(logs),
              };
            }

            await this.stopPreviewProcess("failed");

            return guidance(
              "dev_server_exited",
              `Dev server exited before it answered on port ${port}; fix the command and start again. Last log lines:\n${logTail(logs) || "(no output)"}`,
            );
          } catch (error) {
            await this.stopPreviewProcess("failed");
            throw error;
          }
        }),
      ),
    );
  }

  async previewStatus() {
    const preview = this.livePreview();

    if (preview && !preview.ready) preview.ready = await this.previewAnswers(preview.port);
    const logs = await this.previewLogs();
    const status: PreviewStatus = { running: false, ready: false, state: "stopped", logs };

    // The server may have exited, or been stopped, while we probed and read logs.
    if (!preview || this.livePreview() !== preview) {
      status.message = await this.previewUnavailableMessage();

      return status;
    }

    status.running = true;
    status.ready = preview.ready;
    status.state = preview.ready ? "ready" : "starting";
    status.port = preview.port;
    status.startedAt = preview.startedAt;
    status.expiresAt = preview.expiresAt;
    const hints = preview.ready ? [] : readinessHints(logs, preview.port);

    if (hints.length) status.hints = hints;

    return status;
  }

  previewStop() {
    return Effect.runPromise(
      this.permit.withPermit(
        attempt("preview.stop", async () => {
          await this.stopPreviewProcess();

          return { stopped: true };
        }),
      ),
    );
  }

  /** Authorize a screenshot, first waiting for a still-starting server to answer. */
  async previewCapability(waitMs = PREVIEW_SCREENSHOT_WAIT_MS) {
    const preview = this.livePreview();

    if (!preview) throw new Error(await this.previewUnavailableMessage());
    const deadline = Date.now() + waitMs;

    while (!preview.ready) {
      const answered = await this.previewAnswers(preview.port);

      if (this.livePreview() !== preview) throw new Error(await this.previewUnavailableMessage());

      if (answered) {
        preview.ready = true;
        break;
      }

      if (Date.now() >= deadline) {
        const logs = await this.previewLogs();

        if (this.livePreview() !== preview) throw new Error(await this.previewUnavailableMessage());
        const hints = readinessHints(logs, preview.port);

        throw new Error(
          `Dev server on port ${preview.port} is still running but has not answered since it started at ${new Date(preview.startedAt).toISOString()}; ` +
            `call preview status to follow it, then screenshot again${hints.length ? `. Also: ${hints.join("; ")}` : ""}. Last log lines:\n${logTail(logs) || "(no output)"}`,
        );
      }

      await scheduler.wait(500);
    }

    return { token: preview.token, expiresAt: preview.expiresAt };
  }

  /**
   * WebSocket upgrades from a preview or brokered browser, which RPC cannot carry. Each needs
   * the capability its RPC twin takes: a live preview's token, or a port of a running container.
   */
  override async fetch(request: Request) {
    const headers = new Headers(request.headers);
    const token = headers.get(PREVIEW_TOKEN_HEADER);
    const port = headers.get(BROWSER_PORT_HEADER);
    const ticket = headers.get(PREVIEW_TICKET_HEADER);
    headers.delete(PREVIEW_TOKEN_HEADER);
    headers.delete(BROWSER_PORT_HEADER);
    headers.delete(PREVIEW_TICKET_HEADER);

    if (!isWebSocketUpgrade(request)) return new Response("Not found", { status: 404 });
    const forwarded = new Request(request, { headers });

    // A public request (PreviewSocketIngress): its ticket is its only capability.
    if (ticket !== null) return this.previewSocket(forwarded, ticket);

    if (token !== null) return this.previewFetch(forwarded, token);

    if (port !== null && Schema.is(PreviewPort)(Number(port)))
      return this.browserFetch(forwarded, Number(port));

    return new Response("Not found", { status: 404 });
  }

  /**
   * A single-use ticket for one WebSocket from a live preview's page to path, carrying the
   * page's cookies; null when the preview is stopped, expired or another's (preview-socket.ts).
   */
  previewSocketTicket(token: string, ticket: { path: string; hostname: string; cookie?: string }) {
    const preview = this.livePreview(token);

    if (!preview) return null;
    const now = Date.now();

    for (const [secret, { expiresAt }] of preview.tickets)
      if (expiresAt <= now) preview.tickets.delete(secret);

    // Map order is insertion order: drop the oldest beyond the cap.
    for (const secret of preview.tickets.keys()) {
      if (preview.tickets.size < MAX_PREVIEW_TICKETS) break;
      preview.tickets.delete(secret);
    }

    const secret = ticketSecret();

    preview.tickets.set(secret, {
      ...ticket,
      expiresAt: Math.min(now + PREVIEW_TICKET_MS, preview.expiresAt),
    });

    return secret;
  }

  /**
   * Redeem a WebSocket ticket once: open the page's path on the live preview's port. When the
   * dev server refuses the upgrade or drops the connection, remember why under the ticket, so the
   * shim can report that rather than suspect the ingress Worker (previewSocketFailure).
   */
  private async previewSocket(request: Request, secret: string) {
    const preview = this.livePreview();
    const ticket = preview?.tickets.get(secret);
    preview?.tickets.delete(secret);

    if (!preview || !ticket || ticket.expiresAt <= Date.now())
      return new Response("Preview WebSocket ticket is invalid, used or expired", { status: 404 });
    const headers = new Headers(request.headers);
    headers.delete("Cookie");

    if (ticket.cookie) headers.set("Cookie", ticket.cookie);

    const failed = (message: string) => {
      const now = Date.now();

      for (const [key, { expiresAt }] of preview.socketFailures)
        if (expiresAt <= now) preview.socketFailures.delete(key);

      for (const key of preview.socketFailures.keys()) {
        if (preview.socketFailures.size < MAX_PREVIEW_TICKETS) break;
        preview.socketFailures.delete(key);
      }

      preview.socketFailures.set(secret, { message, expiresAt: now + PREVIEW_TICKET_MS });
    };

    let response: Response;

    try {
      // The page's own origin, so portFetch rewrites a same-origin Origin as it does for HTTP.
      response = await this.portFetch(
        new Request(`http://${ticket.hostname}${ticket.path}`, {
          method: request.method,
          headers,
        }),
        preview.port,
      );
    } catch {
      const message =
        "the dev server closed the connection without answering the WebSocket upgrade";

      failed(message);

      return new Response(message, { status: 502 });
    }

    if (response.status !== 101)
      failed(`the dev server refused the WebSocket upgrade (HTTP ${response.status})`);

    return response;
  }

  /**
   * Why the dev server refused a used ticket's WebSocket, once, or null when nothing was recorded.
   * Still answered once the server has exited (as it may have mid-upgrade), until the preview
   * is stopped or replaced.
   */
  previewSocketFailure(token: string, secret: string) {
    const preview = this.preview?.token === token ? this.preview : undefined;
    const failure = preview?.socketFailures.get(secret);
    preview?.socketFailures.delete(secret);

    return failure && failure.expiresAt > Date.now() ? failure.message : null;
  }

  async previewFetch(request: Request, token: string) {
    const preview = this.livePreview(token);

    if (!preview) return new Response("Preview is unavailable or expired", { status: 404 });

    return this.portFetch(request, preview.port);
  }

  /**
   * Serve a brokered Browser Run page from a port in this workspace's running container.
   * Never starts a container: a browser request must not resurrect a workspace.
   */
  async browserFetch(request: Request, port: number) {
    if (!this.ctx.container?.running)
      return new Response("The workspace container is not running", { status: 503 });

    return this.portFetch(request, port);
  }

  private portFetch(request: Request, port: number) {
    const url = new URL(request.url);
    url.protocol = "http:";
    const page = url.origin;
    // Use an internal host accepted by dev servers, rather than disabling host checks.
    url.host = "localhost";
    // As if the browser had connected to http://localhost itself: no proxy's forwarding headers.
    const headers = withoutEdgeHeaders(new Headers(request.headers));
    headers.set("Host", "localhost");
    // The page's own Origin must match that Host, or same-origin checks refuse it.
    localOrigin(headers, page, url.origin);

    return this.ctx.container!.getTcpPort(port).fetch(
      new Request(url, {
        method: request.method,
        headers,
        body: request.body,
        redirect: "manual",
      }),
    );
  }

  diagnostics() {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        // Deliberately bypass container()/prepare(): even an old or broken
        // checkout must remain inspectable, without starting an empty instance.
        const container = this.ctx.container;

        const setup = yield* attempt("workspace.setup.read", () =>
          this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
        );

        const checkpoint = yield* attempt("workspace.snapshot.read", () =>
          this.ctx.storage.get<WorkspaceSnapshot>("snapshot:checkpoint"),
        );

        const checkpointError = yield* attempt("workspace.snapshot.error.read", () =>
          this.ctx.storage.get<{ turnId: string; error: string }>("snapshot:error"),
        );

        if (!container?.running || this.initialization?.state === "running")
          return {
            running: container?.running ?? false,
            setup,
            checkpoint,
            checkpointError,
            initialization: this.initialization,
          };

        return yield* Effect.acquireUseRelease(
          attempt("sandbox.diagnostics", () =>
            container.exec(["sh", "-c", checkoutDiagnosticsScript], { cwd: "/workspace" }),
          ),
          (process) =>
            Effect.all(
              {
                running: Effect.succeed(true),
                setup: Effect.succeed(setup),
                checkpoint: Effect.succeed(checkpoint),
                checkpointError: Effect.succeed(checkpointError),
                initialization: Effect.succeed(this.initialization),
                stdout: readBounded(process.stdout, { limit: 32_768 }).pipe(Effect.map(redact)),
                stderr: readBounded(process.stderr, { limit: 32_768 }).pipe(Effect.map(redact)),
                exitCode: attempt("sandbox.diagnostics.exit", () => process.exitCode),
              },
              { concurrency: "unbounded" },
            ),
          (process) => Effect.try(() => process.kill(15)).pipe(Effect.ignore),
        ).pipe(Effect.timeout("10 seconds"));
      }),
    );
  }

  async restart() {
    // Do not queue a restart behind a hung dependency install.
    this.setupAbort?.abort();
    this.dependencyAbort?.abort();
    await this.dependencySetup;

    return Effect.runPromise(
      this.permit.withPermit(
        Effect.gen({ self: this }, function* () {
          yield* attempt("preview.stop", () => this.stopPreviewProcess("restarted"));

          if (this.ctx.container?.running)
            yield* attempt("workspace.restart", () => this.ctx.container!.destroy());
          this.initialized = false;
          this.prepared = false;
          this.attachmentsSynced = false;
          this.jobSupervisorInstalled = false;
          this.jobProcesses.clear();
          this.dependencySetup = undefined;
          this.dependencyAbort = undefined;
        }),
      ),
    );
  }
}
