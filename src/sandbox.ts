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

const JOB_RECORDS_KEPT = 30;

const ATTACHMENTS_KEY = "attachments:staged";

const MAX_STAGED_FILES = 1000;

const isStagedFile = (file: StagedFile) =>
  FILE_KEY.test(file.key) &&
  ATTACHMENT_PATH.test(file.path) &&
  Number.isSafeInteger(file.size) &&
  file.size > 0;

const CA_BUNDLE = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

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

  ready: boolean;

  tickets: Map<string, PreviewTicket>;

  socketFailures: Map<string, { message: string; expiresAt: number }>;
};

type PreviewTicket = { path: string; hostname: string; cookie?: string; expiresAt: number };

type InitializationTiming = {
  operation: string;
  startedAt: number;
  state: "running" | "succeeded" | "failed" | "interrupted";
  elapsedMs?: number;
};

type WorkspaceCheckpoint = WorkspaceSnapshot & { pendingRestoreSince?: number };

type ContainerInitialization = InitializationTiming & {
  id: string;
  wasRunning: boolean;
  restoringSnapshot: boolean;
  freshCheckout?: true;
  steps: InitializationTiming[];
};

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

type StreamedOutput = {
  readonly stdout: OutputTail;
  readonly stderr: OutputTail;
  readonly relay?: OutputRelay;
};

const CONTAINER_UNCONFIGURED = "Sandbox Container binding is not configured";

export type RunOptions = {
  readonly timeout?: number;

  readonly executionId?: string;

  readonly onOutput?: (text: string) => void | Promise<void>;
};

type Detachable = { readonly detach: AbortController };

function whenDetached(signal: AbortSignal) {
  return Effect.promise(
    () =>
      new Promise<Option.Option<never>>((resolve) => {
        if (signal.aborted) resolve(Option.none());
        else signal.addEventListener("abort", () => resolve(Option.none()), { once: true });
      }),
  );
}

export type ShellOptions = RunOptions & {
  readonly background?: boolean;
};

export type RunResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut?: true;

  readonly note?: string;
};

export type ShellOutcome = RunResult | ShellJobStarted | ReturnType<typeof guidance>;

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

type FileSystem = Pick<Files, "stat" | "readFile" | "writeFile" | "mkdir">;

export type FileChange = DiffStats & {
  readonly path: string;

  readonly created?: boolean;

  readonly replacements?: number;
};

class FileRefusal extends Schema.TaggedError<FileRefusal>()("FileRefusal", {
  message: Schema.String,
}) {}

export type FileResult = { readonly change: FileChange } | { readonly refused: string };

const INACTIVITY_TIMEOUT_MS = 300_000;
const KEEPALIVE_MS = 60_000;

const commandTimeout = (seconds: number) =>
  Math.min(Math.max(Math.ceil(seconds), 1), SHELL_TIMEOUT_MAX_SECONDS);

const terminate = (process: ExecProcess) =>
  attempt("sandbox.process.terminate", async () => {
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

const JobReport = Schema.Struct({
  state: Schema.Literals(["running", "exited", "lost", "missing"]),
  exitCode: Schema.optional(Schema.Number),
  timedOut: Schema.optional(Schema.Boolean),
  stopped: Schema.optional(Schema.Boolean),
  stopSignalMatched: Schema.optional(Schema.Boolean),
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

async function statIfPresent(files: FileSystem, path: string, signal: AbortSignal) {
  try {
    return await files.stat(path, { signal });
  } catch (cause) {
    if (SandboxFileError.is(cause) && cause.code === "ENOENT") return null;

    throw cause;
  }
}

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

  return yield* attempt("sandbox.file.decode", async () =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  ).pipe(Effect.mapError(() => refuse(`${path} is not UTF-8 text; change it with shell instead`)));
});

type CheckoutCacheSource = "base" | "branch";

type CheckoutCacheProvenance = { generation: string; source: CheckoutCacheSource };

type StoredWorkspaceSetup = WorkspaceSetup & { cacheCheckout?: CheckoutCacheProvenance };

const checkoutGenerationLabel = "checkout-gen";

function checkoutSource(config: WorkspaceConfig, output: string) {
  const lines = output.trimEnd().split("\n");
  const last = lines.at(-1);
  const branchSource = `origin/${config.branch}`;

  if (lines[0] === "checkout: fresh") {
    if (last === "checkout-source: base") return { notice: config.ref, cache: "base" as const };

    if (!config.readOnly && last === "checkout-source: branch")
      return { notice: branchSource, cache: "branch" as const };
  }

  return {
    notice:
      !config.readOnly &&
      lines[0] === "checkout: reused" &&
      last === `checkout-source: ${branchSource}`
        ? branchSource
        : config.ref,
  };
}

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

const pinned = (checkout: { repository: string | undefined }, repository: string) =>
  checkout.repository === undefined ||
  checkout.repository.toLowerCase() !== repository.toLowerCase();

export class Sandbox extends DurableObject<Env> {
  private readonly permit = Semaphore.makeUnsafe(1);
  private initialized = false;
  private prepared = false;

  private lastActivity = 0;

  private checkpointTimeoutMs = CHECKPOINT_TIMEOUT_MS;

  private readonly gitGrants = new Map<
    "read" | "write",
    { token: string; at: number; used: number }
  >();

  private gitGrantIdleMs = GIT_GRANT_IDLE_MS;
  private gitGrantMaxMs = GIT_GRANT_MAX_MS;

  private gitCheckout:
    | { agent: string; repository: string | undefined; readOnly: boolean; recorded: boolean }
    | undefined;
  private setupAbort: AbortController | undefined;
  private setupOperations = 0;

  private readonly executions = new Map<string, AbortController>();

  private readonly earlyCancels = new Map<string, number>();

  private readonly detachable = new Map<string, Detachable>();
  private dependencySetup: Promise<void> | undefined;
  private dependencyIntercepting = false;
  private cacheCheckout?: { provenance: CheckoutCacheProvenance; readOnly?: true };
  private dependencyAbort: AbortController | undefined;
  private readonly loopback: SandboxState["exports"];
  private preview?: RunningPreview;
  private initialization?: ContainerInitialization;

  private jobSupervisorInstalled = false;

  private readonly jobProcesses = new Map<string, ExecProcess>();

  private attachmentsSynced = false;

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
    this.initialized = false;
    this.prepared = false;
    let restoreId: string | undefined;
    let firstProbeError: string | undefined;

    return yield* this.timeInitialization(
      initialization,
      "total",
      Effect.gen({ self: this }, function* () {
        const workspace = yield* this.timeInitialization(
          initialization,
          "workspace.read",
          attempt("workspace.read", () => this.ctx.storage.get<WorkspaceConfig>("workspace")),
        );

        const snapshot = yield* this.timeInitialization(
          initialization,
          "workspace.snapshot.read",
          attempt("workspace.snapshot.read", () =>
            this.ctx.storage.get<WorkspaceCheckpoint>("snapshot:checkpoint"),
          ),
        );

        const wasRunning = container.running;
        let prepared = false;
        restoreId = snapshot?.id;

        const unsavedSince = snapshot
          ? yield* attempt("workspace.unsaved", () =>
              this.ctx.storage.get<number>("workspace:unsaved"),
            )
          : undefined;

        initialization.restoringSnapshot = Boolean(
          snapshot &&
          (!wasRunning ||
            (unsavedSince !== undefined && snapshot.pendingRestoreSince === unsavedSince)),
        );

        const start = Effect.gen({ self: this }, function* () {
          if (
            snapshot &&
            unsavedSince !== undefined &&
            snapshot.pendingRestoreSince !== unsavedSince
          ) {
            yield* attempt("workspace.snapshot.pending", () =>
              this.ctx.storage.put("snapshot:checkpoint", {
                ...snapshot,
                pendingRestoreSince: unsavedSince,
              }),
            );
            snapshot.pendingRestoreSince = unsavedSince;
          }

          yield* attempt("workspace.start", () =>
            Promise.resolve(
              container.start({
                ...(snapshot
                  ? { containerSnapshot: { id: snapshot.id } }
                  : {
                      image: container.images.sandbox,
                      ...(workspace && {
                        labels: { [checkoutGenerationLabel]: initialization.id },
                      }),
                    }),
                instance: "standard-3",
                enableInternet: false,
              }),
            ),
          );
        });

        if (!wasRunning) {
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
          this.dependencyIntercepting = false;
          this.cacheCheckout = undefined;
          this.attachmentsSynced = false;
          this.jobSupervisorInstalled = false;
          this.jobProcesses.clear();
          yield* this.timeInitialization(initialization, "workspace.start", start);

          if (workspace && !snapshot) initialization.freshCheckout = true;
        }

        if (workspace) {
          const outbound = this.loopback.WorkspaceOutbound({
            props: { ...workspace, sandbox: String(this.ctx.id) },
          });

          const installInterceptors = Effect.gen({ self: this }, function* () {
            if (!this.dependencyIntercepting || firstProbeError)
              yield* this.timeInitialization(
                initialization,
                "workspace.network.http",
                attempt("workspace.network.http", () =>
                  container.interceptAllOutboundHttp(outbound),
                ),
              );

            yield* this.timeInitialization(
              initialization,
              "workspace.network.https",
              attempt("workspace.network.https", () =>
                container.interceptOutboundHttps("*", outbound),
              ),
            );
          });

          yield* installInterceptors;

          if (wasRunning || snapshot) {
            const setup = yield* this.timeInitialization(
              initialization,
              "workspace.setup.read",
              attempt("workspace.setup.read", () =>
                this.ctx.storage.get<StoredWorkspaceSetup>("workspace:setup"),
              ),
            );

            const probeTimeout = 120;

            const probe = this.execute(
              "test -f /workspace/ready && test -d /workspace/repo/.git",
              "/workspace",
              probeTimeout,
              container,
            );

            const ready = yield* this.timeInitialization(
              initialization,
              "workspace.restore.probe",
              snapshot
                ? probe.pipe(
                    Effect.catch((error) => {
                      if (
                        !(error instanceof OperationError) ||
                        error.operation !== "sandbox.exec" ||
                        !/exec\(\) cannot be called on a container that is not running|The container has not been started/i.test(
                          error.message,
                        ) ||
                        container.running
                      )
                        return Effect.fail(error);

                      firstProbeError = error.message;
                      initialization.restoringSnapshot = true;

                      return start.pipe(Effect.andThen(probe));
                    }),
                    Effect.filterOrFail(
                      (result) => result.exitCode === 0,
                      () =>
                        new OperationError({
                          operation: "workspace.restore",
                          message:
                            "Snapshot is missing its prepared checkout; refusing a fresh clone",
                          details: null,
                        }),
                    ),
                    Effect.tap(() => (firstProbeError ? installInterceptors : Effect.void)),
                    Effect.timeout(`${probeTimeout} seconds`),
                  )
                : probe,
            );

            if (snapshot && setup?.state === "failed") yield* this.setupStatus("installing");

            prepared =
              ready.exitCode === 0 &&
              (Boolean(snapshot) ||
                setup?.state === "installing" ||
                setup?.state === "ready" ||
                setup?.state === "warning");

            const provenance = setup?.cacheCheckout;

            if (
              prepared &&
              wasRunning &&
              !initialization.restoringSnapshot &&
              setup?.state === "installing" &&
              provenance
            ) {
              if (this.cacheCheckout?.provenance.generation !== provenance.generation) {
                const info = yield* attempt("workspace.cache.generation", () =>
                  container.inspect(),
                ).pipe(Effect.orElseSucceed(() => null));

                this.cacheCheckout =
                  info?.labels[checkoutGenerationLabel] === provenance.generation
                    ? { provenance, readOnly: true }
                    : undefined;
              }
            }
          }
        }

        yield* this.timeInitialization(
          initialization,
          "sandbox.inactivity",
          attempt("sandbox.inactivity", () =>
            container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
          ),
        );

        if (workspace && snapshot && initialization.restoringSnapshot) {
          yield* this.timeInitialization(
            initialization,
            "workspace.restore.record",
            this.recordRestore(workspace, snapshot),
          );
        }

        this.prepared = prepared;
        this.initialized = true;

        return container;
      }).pipe(
        Effect.mapError((error) => {
          if (!restoreId) return error;

          const lastError = exceptionDetails(error).message;

          const outcome = firstProbeError
            ? `First probe: ${firstProbeError} Last error: ${lastError}`
            : lastError;

          return new OperationError({
            operation: "workspace.restore",
            message: `Unable to restore snapshot ${restoreId}: ${outcome}. The saved snapshot is retained; stop and report this error.`,
            details: { snapshotId: restoreId, firstError: firstProbeError ?? lastError, lastError },
          });
        }),
      ),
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

  private heartbeat(container: Container): Effect.Effect<never> {
    return Effect.forever(
      Effect.sleep(`${KEEPALIVE_MS / 1000} seconds`).pipe(Effect.andThen(this.touch(container))),
    );
  }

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

      return checkoutSource(config, result.stdout);
    }).pipe(
      Effect.onError((cause) =>
        Effect.gen({ self: this }, function* () {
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
      this.ctx.storage.put<StoredWorkspaceSetup>("workspace:setup", {
        ...status,
        ...(this.cacheCheckout && { cacheCheckout: this.cacheCheckout.provenance }),
      }),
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

  checkpoint(turnId: string) {
    return Effect.runPromise(
      this.permit.withPermit(
        Effect.gen({ self: this }, function* () {
          const previous = yield* attempt("workspace.snapshot.read", () =>
            this.ctx.storage.get<WorkspaceCheckpoint>("snapshot:checkpoint"),
          );

          if (previous?.turnId === turnId) {
            const { pendingRestoreSince: _, ...snapshot } = previous;

            return snapshot;
          }

          if (!this.ctx.container?.running) return null;
          const container = yield* this.container();

          if (!this.prepared) return null;

          const setup = yield* attempt("workspace.setup.read", () =>
            this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
          );

          if (setup?.state === "installing") this.startDependencySetup(container);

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

        await tx.delete("workspace:unsaved");
      }),
    );
  }

  private markUnsaved() {
    return attempt("workspace.unsaved", () =>
      this.ctx.storage.transaction(async (tx) => {
        if (!(await tx.get<number>("workspace:unsaved")))
          await tx.put("workspace:unsaved", Date.now());
      }),
    );
  }

  private recordRestore(
    workspace: WorkspaceConfig,
    checkpoint: WorkspaceCheckpoint | null,
    source = workspace.ref,
  ) {
    return attempt("workspace.restore.record", () =>
      this.ctx.storage.transaction(async (tx) => {
        const unsavedSince = await tx.get<number>("workspace:unsaved");

        if (!unsavedSince) return false;

        let snapshot: WorkspaceSnapshot | null = null;

        if (checkpoint) {
          const { pendingRestoreSince, ...rest } = checkpoint;
          snapshot = rest;

          if (pendingRestoreSince !== undefined) await tx.put("snapshot:checkpoint", snapshot);
        }

        const restore: WorkspaceRestore = {
          restoredAt: Date.now(),
          unsavedSince,
          snapshot,
          ref: source,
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
              snapshotId: checkpoint?.id ?? null,
            })
          : Effect.void,
      ),
    );
  }

  private installDependencies = Effect.fn("Sandbox.installDependencies")(function* (
    this: Sandbox,
    container: Container,
    cache?: Sandbox["cacheCheckout"],
  ) {
    const started = Date.now();

    const workspace = yield* attempt("workspace.read", () =>
      this.ctx.storage.get<WorkspaceConfig>("workspace"),
    );

    if (!workspace) return undefined;

    const token = cache ? crypto.randomUUID() : undefined;

    const ordinaryOutbound = this.loopback.WorkspaceOutbound({
      props: { ...workspace, sandbox: String(this.ctx.id) },
    });

    const setupOutbound = token
      ? this.loopback.WorkspaceOutbound({
          props: {
            ...workspace,
            dependencyCacheToken: token,
            ...(cache?.provenance.source === "branch" && {
              dependencyCacheBranch: workspace.branch,
            }),
            ...(cache?.readOnly && { dependencyCacheReadOnly: true }),
            sandbox: String(this.ctx.id),
          },
        })
      : ordinaryOutbound;

    const cacheEnv = token ? `DOLLY_DEPENDENCY_CACHE_TOKEN=${token} ` : "";

    return yield* Effect.acquireUseRelease(
      attempt("workspace.cache.enable", async () => {
        this.dependencyIntercepting = true;

        try {
          await container.interceptAllOutboundHttp(setupOutbound);
        } catch (error) {
          this.dependencyIntercepting = false;
          throw error;
        }
      }),
      () =>
        Effect.gen({ self: this }, function* () {
          const result = yield* this.execute(
            `${cacheEnv}python3 /usr/local/lib/dolly-setup.py --once`,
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

            dependencies: result.exitCode === 2 ? ("installed" as const) : ("failed" as const),
          };
        }),
      () =>
        attempt("workspace.cache.disable", () =>
          container.interceptAllOutboundHttp(ordinaryOutbound),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              this.dependencyIntercepting = false;
            }),
          ),
          Effect.orDie,
        ),
    ).pipe(Effect.catchCause((cause) => Effect.succeed(setupFailure(cause))));
  });

  private startDependencySetup(container: Container) {
    if (this.dependencySetup) return;

    const controller = new AbortController();
    const cache = this.cacheCheckout;
    this.dependencyAbort = controller;

    this.dependencySetup = Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const warning = yield* this.installDependencies(container, cache).pipe(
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

  async warm(config: WorkspaceConfig, agent?: string) {
    const existing = await this.ctx.storage.get<WorkspaceConfig>("workspace");

    if (existing && JSON.stringify(existing) !== JSON.stringify(config))
      throw new OperationError({
        operation: "workspace.configure",
        message: "This conversation already owns a different workspace",
        details: null,
      });

    await this.rememberAgent(agent);

    if (!existing) {
      await this.ctx.storage.put("workspace", config);
      this.initialized = false;
      await Effect.runPromise(this.setupStatus("queued"));
    }

    await this.ctx.storage.setAlarm(Date.now() + 1000);
    this.ctx.waitUntil(this.prepareSerialized(config).catch(() => {}));

    return { queued: true };
  }

  async alarm() {
    const config = await this.ctx.storage.get<WorkspaceConfig>("workspace");

    if (config) await this.prepareSerialized(config).catch(() => {});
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

    const previousInitialization = this.initialization;
    const container = yield* this.container();
    const initialization = this.initialization;

    const info = {
      repository: config.repository,
      branch: config.branch,
      ref: config.ref ?? "HEAD",
    };

    if (this.prepared) {
      const setup = yield* attempt("workspace.setup.read", () =>
        this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
      );

      if (setup?.state === "installing") this.startDependencySetup(container);

      return {
        ...info,
        setup,
      };
    }

    this.cacheCheckout = undefined;
    yield* this.setupStatus("checkout");
    const source = yield* this.checkout(config);
    yield* this.recordRestore(config, null, source.notice);

    if (initialization !== previousInitialization && initialization?.freshCheckout && source.cache)
      this.cacheCheckout = { provenance: { generation: initialization.id, source: source.cache } };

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
      this.permit.withPermit(
        this.prepareWorkspace(config).pipe(
          Effect.onError((cause) => {
            const error = Cause.squash(cause);

            if (error instanceof OperationError && error.operation === "workspace.restore")
              return Effect.void;

            return this.setupStatus("failed", exceptionDetails(error).message).pipe(Effect.ignore);
          }),
        ),
      ),
    );
  }

  async prepare(config: WorkspaceConfig, agent?: string) {
    const prepared = await this.prepareSerialized(config);

    await this.rememberAgent(agent);

    const restored = await this.ctx.storage.transaction(async (tx) => {
      const restore = await tx.get<WorkspaceRestore>("workspace:restored");

      if (restore) await tx.delete("workspace:restored");

      return restore;
    });

    return { ...prepared, restored: restored ? restoreNotice(restored) : undefined };
  }

  private async rememberAgent(agent: string | undefined) {
    if (!agent) return;

    const checkout = await this.storedCheckout();

    if (checkout.recorded) return;

    this.gitCheckout = { ...checkout, agent, recorded: true };
    await this.ctx.storage.put("workspace:agent", agent);
  }

  async gitGrant(input: GitGrantRequest): Promise<GitGrantResult> {
    const checkout = await this.storedCheckout();

    if (pinned(checkout, input.repository) || (input.write && checkout.readOnly))
      return { ok: false, code: "failed" };

    if (input.workflowRepositoryId !== undefined) return this.mintGrant("owner", input);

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

  async gitFacts(input: GitFactsRequest): Promise<GitFactsResult> {
    const checkout = await this.storedCheckout();

    if (pinned(checkout, input.repository)) return { ok: false, code: "failed" };

    return this.askHost(checkout, (host) => this.mintFacts(host, input));
  }

  async gitPolicy(input: GitFactsRequest): Promise<GitPolicyResult> {
    const checkout = await this.storedCheckout();

    if (pinned(checkout, input.repository)) return { ok: false, code: "failed" };

    return this.askHost(checkout, (host) => this.mintPolicy(host, input));
  }

  private async askHost<T extends { ok: true } | GitRefusal>(
    checkout: { agent: string },
    ask: (agent: string) => Promise<T>,
  ): Promise<T> {
    const answer = await ask(checkout.agent);

    if (answer.ok || checkout.agent === "owner") return answer;

    console.error("git_guard_host_unavailable", { host: checkout.agent, code: answer.code });

    return ask("owner");
  }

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

        await streamed.relay?.close();
      });
  }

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

            this.heartbeat(container),
          ).pipe(Effect.timeoutOption(`${timeout} seconds`));

          const finished = yield* detachable
            ? running.pipe(Effect.raceFirst(whenDetached(detachable.detach.signal)))
            : running;

          if (Option.isSome(finished)) return finished.value;

          const sofar = { stdout: streamed.stdout.text(), stderr: streamed.stderr.text() };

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
          ? Effect.try(() => process.kill(10)).pipe(Effect.ignore)
          : (exited ? Effect.void : terminate(process)).pipe(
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

  private liveContainer() {
    const container = this.ctx.container;

    return container?.running ? container : undefined;
  }

  private runningJobs = Effect.fn("Sandbox.runningJobs")(function* (this: Sandbox) {
    let running = 0;

    for (const record of yield* this.jobRecords())
      if (!record.outcome && (yield* this.probeJob(record)).state === "running") running++;

    return running;
  });

  private updateJobRecord(
    record: ShellJobRecord,
    patch: Partial<Pick<ShellJobRecord, "stopped" | "stopDelivered" | "outcome">>,
  ) {
    return attempt("sandbox.job.record", () =>
      this.ctx.storage.transaction(async (tx) => {
        const key = `${JOB_RECORD_PREFIX}${record.id}`;
        const current = await tx.get<ShellJobRecord>(key);
        const updated = { ...(current ?? record), ...patch };

        if (current) await tx.put(key, updated);

        return updated;
      }),
    );
  }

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
            ? { ...base, state: Date.now() - record.startedAt < 10_000 ? "running" : "lost" }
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
        stopSignalMatched: status.stopSignalMatched,
        finishedAt: status.finishedAt ?? Date.now(),
      };

      record = yield* this.updateJobRecord(record, { outcome });

      if (status.state === "exited" && this.prepared) yield* this.markUnsaved();
    }

    const { stopSignalMatched, ...visible } = status;

    return {
      ...visible,
      stopped: status.stopped ?? record.stopped,
      ...(record.stopDelivered &&
        status.state === "exited" &&
        stopSignalMatched && {
          stopSignalMatched,
        }),
    };
  });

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

          const {
            stdout: _stdout,
            stderr: _stderr,
            stopSignalMatched: _confirmed,
            ...summary
          } = status;

          jobs.push(summary);
        }

        return { jobs };
      }),
    );
  }

  shellJobStop(
    id: string,
  ): Promise<(ShellJobStatus & { stopCommandExitCode?: number }) | ReturnType<typeof guidance>> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const key = `${JOB_RECORD_PREFIX}${id}`;

        const record = yield* attempt("sandbox.job.record", () =>
          this.ctx.storage.get<ShellJobRecord>(key),
        );

        if (!record) return guidance("not_found", `No background command ${id} in this sandbox`);

        const container = this.liveContainer();

        if (record.outcome || !container) {
          const { stopSignalMatched: _, ...status } = yield* this.probeJob(record);

          return status;
        }

        let stopping = yield* this.updateJobRecord(record, { stopped: true });

        const requested = yield* this.jobCommand(container, [
          "stop",
          `${SHELL_JOB_DIRECTORY}/${id}`,
        ]);

        const delivered = requested.exitCode === 0 && requested.stdout.trim() === "stopping";

        if (delivered) stopping = yield* this.updateJobRecord(stopping, { stopDelivered: true });

        let status = yield* this.probeJob(stopping);

        for (let tries = 0; status.state === "running" && tries < 10; tries++) {
          yield* Effect.sleep("500 millis");
          status = yield* this.probeJob(stopping);
        }

        if (delivered) return status;

        const { stopSignalMatched: _, ...notDelivered } = status;

        return {
          ...notDelivered,
          ...(requested.exitCode !== 0 && { stopCommandExitCode: requested.exitCode }),
        };
      }),
    );
  }

  cancel(executionId: string) {
    const execution = this.executions.get(executionId);

    if (execution) {
      execution.abort();

      return true;
    }

    const now = Date.now();

    for (const [id, at] of this.earlyCancels) if (now - at > 60_000) this.earlyCancels.delete(id);
    this.earlyCancels.set(executionId, now);

    return false;
  }

  private files = Effect.fn("Sandbox.files")(function* (this: Sandbox) {
    const files: FileSystem = new Files(yield* this.container());

    return files;
  });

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

  private syncAttachments() {
    return Effect.gen({ self: this }, function* () {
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

      if (complete && generation === this.attachmentsGeneration) this.attachmentsSynced = true;
    }).pipe(
      Effect.timeout("120 seconds"),

      Effect.catch((error) =>
        Effect.logWarning({
          event: "sandbox_attachments_failed",
          sandboxId: String(this.ctx.id),
          error: redact(exceptionDetails(error).message),
        }),
      ),
    );
  }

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

  readFile(path: string, range: FileRange = {}) {
    return this.fileOperation((files) =>
      attempt("sandbox.file.open", (signal) => files.readFile(path, { signal })).pipe(
        Effect.flatMap((response) => readWindow(response.body, range)),
      ),
    );
  }

  writeFile(path: string, content: string) {
    return this.fileOperation((files) => fileResult(writeChange(files, path, content)), true);
  }

  editFile(path: string, edit: Edit) {
    return this.fileOperation((files) => fileResult(editChange(files, path, edit)), true);
  }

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
      return "";
    }
  }

  private async previewUnavailableMessage() {
    return previewUnavailable(await this.ctx.storage.get<PreviewRecord>(PREVIEW_RECORD_KEY));
  }

  private async endPreview(preview: RunningPreview, ended: PreviewEnd) {
    if (preview.expiresAt <= Date.now()) return;
    const record = await this.ctx.storage.get<PreviewRecord>(PREVIEW_RECORD_KEY);

    if (record?.startedAt !== preview.startedAt || record.ended) return;
    await this.ctx.storage.put(PREVIEW_RECORD_KEY, { ...record, ended, endedAt: Date.now() });
  }

  private async stopPreviewProcess(ended: PreviewEnd = "stopped") {
    const preview = this.preview;
    this.preview = undefined;

    if (!preview) return;

    const recorded = this.endPreview(preview, ended);
    void recorded.catch(() => {});

    try {
      if (!preview.exited) {
        preview.process.kill(15);
        await preview.process.exitCode;
      }
    } catch (error) {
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

          if (await this.previewAnswers(port))
            throw new Error("Preview port is already in use; choose another port");
          const workspace = await this.ctx.storage.get("workspace");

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

    if (ticket !== null) return this.previewSocket(forwarded, ticket);

    if (token !== null) return this.previewFetch(forwarded, token);

    if (port !== null && Schema.is(PreviewPort)(Number(port)))
      return this.browserFetch(forwarded, Number(port));

    return new Response("Not found", { status: 404 });
  }

  previewSocketTicket(token: string, ticket: { path: string; hostname: string; cookie?: string }) {
    const preview = this.livePreview(token);

    if (!preview) return null;
    const now = Date.now();

    for (const [secret, { expiresAt }] of preview.tickets)
      if (expiresAt <= now) preview.tickets.delete(secret);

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

  async browserFetch(request: Request, port: number) {
    if (!this.ctx.container?.running)
      return new Response("The workspace container is not running", { status: 503 });

    return this.portFetch(request, port);
  }

  private portFetch(request: Request, port: number) {
    const url = new URL(request.url);
    url.protocol = "http:";
    const page = url.origin;

    url.host = "localhost";

    const headers = withoutEdgeHeaders(new Headers(request.headers));
    headers.set("Host", "localhost");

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
        const container = this.ctx.container;

        const setup = yield* attempt("workspace.setup.read", () =>
          this.ctx.storage.get<WorkspaceSetup>("workspace:setup"),
        );

        const storedCheckpoint = yield* attempt("workspace.snapshot.read", () =>
          this.ctx.storage.get<WorkspaceCheckpoint>("snapshot:checkpoint"),
        );

        const { pendingRestoreSince: _, ...snapshot } = storedCheckpoint ?? {};
        const checkpoint = storedCheckpoint ? snapshot : undefined;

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
          this.dependencyIntercepting = false;
          this.cacheCheckout = undefined;
        }),
      ),
    );
  }
}
