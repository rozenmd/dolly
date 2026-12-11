import type { Agent } from "./agent";
import type { Auth } from "./auth";
import type { Projects } from "./projects";
import type { TranscriptSearch } from "./transcript-search";
import type { Sandbox } from "./sandbox";
import type { ClaudeCode } from "./claude-code";

export interface Env {
  ASSETS: Fetcher;
  SCREENSHOTS: R2Bucket;
  PR_SCREENSHOTS: R2Bucket;
  PR_SCREENSHOTS_URL: string;
  DEPENDENCY_CACHE: R2Bucket;
  BROWSER: BrowserRun;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ACCESS_LOCAL_DEV?: string;
  /** Test only: makes every 304 verify against a full build, so a missed writer fails loudly. */
  DOLLY_TEST?: string;
  /** Local development only (dev-seed.ts); never set by the production config. */
  DEV_SIGNED_IN?: string;
  AGENT: DurableObjectNamespace<Agent>;
  AUTH: DurableObjectNamespace<Auth>;
  PROJECTS: DurableObjectNamespace<Projects>;
  SEARCH: DurableObjectNamespace<TranscriptSearch>;
  SANDBOX: DurableObjectNamespace<Sandbox>;
  CLAUDE_CODE: DurableObjectNamespace<ClaudeCode>;
}
