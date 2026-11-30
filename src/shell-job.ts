/**
 * Shell tool commands that outlive their tool call: a foreground command that reaches its timeout
 * moves to the background instead of being stopped, and `background: true` starts one there. The
 * command keeps running in the sandbox under container/job.py, its output going to files, and the
 * session is told when it ends (shell-job-wait.ts). Shared by the Sandbox and the Agent.
 */

/** Tools added for background commands (agent.ts migrates older sessions' tool lists). */
export const SHELL_JOB_TOOL_NAMES = ["shell_jobs"] as const;

/** Seconds a foreground command runs before it moves to the background, when the model doesn't say. */
export const SHELL_BACKGROUND_AFTER_SECONDS = 120;

/** The longest any command may run, foreground and background together; then it is stopped. */
export const SHELL_JOB_MAX_SECONDS = 2 * 60 * 60;

/** Background commands one sandbox may run at once. */
export const SHELL_JOB_LIMIT = 4;

/** Bytes of each of stdout and stderr a job status (and its notification) carries: the end. */
export const SHELL_JOB_TAIL_BYTES = 16_384;

/**
 * The most `job.py status` prints: JSON escaping can make each tail byte six (a control byte
 * becomes \u0000), for both streams, plus the outcome fields.
 */
export const SHELL_JOB_STATUS_MAX_BYTES = 2 * 6 * SHELL_JOB_TAIL_BYTES + 16_384;

/** Where jobs keep their output: outside the checkout, so git never sees it. */
export const SHELL_JOB_DIRECTORY = "/workspace/.dolly-jobs";

export const shellJobFiles = (id: string) => ({
  stdout: `${SHELL_JOB_DIRECTORY}/${id}/stdout`,
  stderr: `${SHELL_JOB_DIRECTORY}/${id}/stderr`,
});

/** A command that is still running, in the background. */
export type ShellJobStarted = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: null;
  readonly background: {
    readonly id: string;
    /** Set when a foreground command reached its timeout and moved to the background. */
    readonly movedAfterSeconds?: number;
    readonly outputFiles: { readonly stdout: string; readonly stderr: string };
  };
};

/** What the Sandbox knows about a background command. */
export type ShellJobStatus = {
  readonly id: string;
  readonly command: string;
  /** lost: neither running nor finished, as when the container was replaced. unknown: no such job. */
  readonly state: "running" | "exited" | "lost" | "unknown";
  readonly exitCode?: number;
  /** Stopped at SHELL_JOB_MAX_SECONDS. */
  readonly timedOut?: boolean;
  /** Stopped with shell_jobs stop. */
  readonly stopped?: boolean;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
  readonly outputFiles?: { readonly stdout: string; readonly stderr: string };
};

/** How a background command ended, as first observed. */
export type ShellJobOutcome = Pick<
  ShellJobStatus,
  "state" | "exitCode" | "timedOut" | "stopped" | "finishedAt"
>;

/** A background command the Sandbox started, kept in its storage. */
export type ShellJobRecord = {
  readonly id: string;
  readonly command: string;
  readonly startedAt: number;
  /** Set once it ended (or was lost); its output stays readable in its directory for a day. */
  outcome?: ShellJobOutcome;
  /** Stopped through shell_jobs: its caller already knows, so no notification follows. */
  stopped?: boolean;
};

export const SHELL_BACKGROUND_INSTRUCTION =
  "The command is still running in the background. You will be told in this session when it finishes, with its exit code and the end of its output: do not poll for it. Repeatedly sleeping and reading its output files, or calling shell_jobs status in a loop, is polling, not useful work. Keep working on anything that does not depend on the result; if nothing is left, end your turn and you will be resumed when it finishes. Do not start another copy while it runs; stop it with shell_jobs if you must.";

export const newShellJobId = () => `job-${crypto.randomUUID().slice(0, 8)}`;

/** How long the job's waiter sleeps before its `polls`-th check: soon at first, then every 30 s. */
export function shellJobPollDelay(polls: number) {
  return [5_000, 10_000, 15_000, 20_000][polls] ?? 30_000;
}
