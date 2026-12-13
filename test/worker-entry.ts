import * as worker from "../src/index";
import { trackObject } from "./storage-objects";

export {
  default,
  AutomationIngress,
  ClaudeCodeOutbound,
  GitHubIngress,
  PreviewOutbound,
  PreviewSocketIngress,
  SandboxOutbound,
  SlackIngress,
  WorkspaceOutbound,
} from "../src/index";

export const Agent = trackObject("AGENT", worker.Agent);
export const Auth = trackObject("AUTH", worker.Auth);
export const Projects = trackObject("PROJECTS", worker.Projects);
export const TranscriptSearch = trackObject("SEARCH", worker.TranscriptSearch);
export const Sandbox = trackObject("SANDBOX", worker.Sandbox);
export const ClaudeCode = trackObject("CLAUDE_CODE", worker.ClaudeCode);
export const GitHubInbox = trackObject("GITHUB_INBOX", worker.GitHubInbox);
