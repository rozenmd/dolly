
export const SHELL_JOB_TOOL_NAMES = ["shell_jobs"] as const;

export const SHELL_BACKGROUND_AFTER_SECONDS = 120;

export const SHELL_JOB_MAX_SECONDS = 2 * 60 * 60;

export const SHELL_JOB_LIMIT = 4;

export const SHELL_JOB_TAIL_BYTES = 16_384;

export const SHELL_JOB_STATUS_MAX_BYTES = 2 * 6 * SHELL_JOB_TAIL_BYTES + 16_384;

export const SHELL_JOB_DIRECTORY = "/workspace/.dolly-jobs";

export const shellJobFiles = (id: string) => ({
  stdout: `${SHELL_JOB_DIRECTORY}/${id}/stdout`,
  stderr: `${SHELL_JOB_DIRECTORY}/${id}/stderr`,
});

export type ShellJobStarted = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: null;
  readonly background: {
    readonly id: string;
                                                                                         
    readonly movedAfterSeconds?: number;
    readonly outputFiles: { readonly stdout: string; readonly stderr: string };
  };
};

export type ShellJobStatus = {
  readonly id: string;
  readonly command: string;
                                                                                                      
  readonly state: "running" | "exited" | "lost" | "unknown";
  readonly exitCode?: number;
                                          
  readonly timedOut?: boolean;
                                      
  readonly stopped?: boolean;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
  readonly outputFiles?: { readonly stdout: string; readonly stderr: string };
};

export type ShellJobOutcome = Pick<
  ShellJobStatus,
  "state" | "exitCode" | "timedOut" | "stopped" | "finishedAt"
>;

export type ShellJobRecord = {
  readonly id: string;
  readonly command: string;
  readonly startedAt: number;
                                                                                               
  outcome?: ShellJobOutcome;
                                                                                          
  stopped?: boolean;
};

export const SHELL_BACKGROUND_INSTRUCTION =
  "The command is still running in the background. You will be told in this session when it finishes, with its exit code and the end of its output: do not poll for it. Repeatedly sleeping and reading its output files, or calling shell_jobs status in a loop, is polling, not useful work. Keep working on anything that does not depend on the result; if nothing is left, end your turn and you will be resumed when it finishes. Do not start another copy while it runs; stop it with shell_jobs if you must.";

export const newShellJobId = () => `job-${crypto.randomUUID().slice(0, 8)}`;

export function shellJobPollDelay(polls: number) {
  return [5_000, 10_000, 15_000, 20_000][polls] ?? 30_000;
}
