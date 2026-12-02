import * as Schema from "effect/Schema";

/**
 * Guidance: a tool working as designed and telling the agent what to do next, such as "that pull
 * request doesn't exist" or "the job is still running, wait for it". The agent gets it as an
 * `{ ok: false, code, message }` reply, like any other refusal, but it is not a Dolly problem, so
 * it is never logged as a papercut (papercuts.ts `toolFailure` skips these codes).
 *
 * A code belongs here only when every reply with it is the agent's own question answered "no" or
 * a precondition it can meet by itself. Failures that point to a misconfiguration (a repository
 * the App can't see, a refused log download, a port taken by another service) keep their own codes
 * and are still logged.
 */
export const GUIDANCE_CODES = [
  /** The repository is readable, but the object asked for (file, PR, run, job, log) is not in it. */
  "not_found",
  /** A pull request moved on since the head the agent read. */
  "stale_commit",
  /** A job's log exists only once the job completes. */
  "job_in_progress",
  /** The check run asked for is another App's check, not an Actions job: read it elsewhere. */
  "not_actions_job",
  /** A preview is already running: stop it before starting another. */
  "preview_running",
  /** The preview command exited before it served: its log says why. */
  "dev_server_exited",
  /** The page loaded without the waitFor selector, or the selector is not valid CSS. */
  "selector_missing",
  /** Too many background shell commands are running: wait for one or stop one. */
  "shell_jobs_busy",
] as const;

export type GuidanceCode = (typeof GUIDANCE_CODES)[number];

/** Whether a reply's code is guidance. */
export const isGuidanceCode = Schema.is(Schema.Literals(GUIDANCE_CODES));

/** The reply a tool returns for guidance. */
export const guidance = (code: GuidanceCode, message: string) => ({
  ok: false as const,
  code,
  message,
});

/**
 * Thrown where guidance is found deep inside a helper; the tool turns it into {@link guidance}.
 * Only within one isolate: across RPC an error keeps its message but not its class, so a Durable
 * Object returns {@link guidance} instead of throwing this.
 */
export class GuidanceError extends Error {
  constructor(
    readonly code: GuidanceCode,
    message: string,
  ) {
    super(message);
    this.name = "GuidanceError";
  }
}
