import * as Schema from "effect/Schema";

export const GUIDANCE_CODES = [
                                                                                                     
  "not_found",
                                                               
  "stale_commit",
                                                        
  "job_in_progress",
                                                                                               
  "not_actions_job",
                                                                       
  "preview_running",
                                                                       
  "dev_server_exited",
                                                                                        
  "selector_missing",
                                                                                  
  "shell_jobs_busy",
] as const;

export type GuidanceCode = (typeof GUIDANCE_CODES)[number];

export const isGuidanceCode = Schema.is(Schema.Literals(GUIDANCE_CODES));

export const guidance = (code: GuidanceCode, message: string) => ({
  ok: false as const,
  code,
  message,
});

export class GuidanceError extends Error {
  constructor(
    readonly code: GuidanceCode,
    message: string,
  ) {
    super(message);
    this.name = "GuidanceError";
  }
}
