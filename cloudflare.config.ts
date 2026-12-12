import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { readAccessSettings } from "./scripts/access-settings.ts";
import { screenshotsBucket } from "./infra/screenshots.ts";
import { dependencyCacheBucket } from "./infra/dependency-cache.ts";
import { prScreenshotsBucket } from "./infra/pr-screenshots.ts";
import { containerImageSource, containerImages } from "./scripts/container-images.ts";

const workerName = "dolly";
const access = readAccessSettings();

const sandbox = defineContainer({
  name: "dolly-sandbox",
  schedulingPolicy: "durable-object",
  images: { sandbox: containerImageSource(containerImages.sandbox) },
});

// Trusted: it only runs the Claude Code bridge (claude-bridge/), never the agent's commands.
const claudeCode = defineContainer({
  name: "dolly-claude-code",
  schedulingPolicy: "durable-object",
  images: { claude: containerImageSource(containerImages.claude) },
});

export default defineConfig({
  worker: {
    name: workerName,
    previewUrls: false,
    entrypoint: "./src/worker.ts",
    assets: { runWorkerFirst: true },
    compatibilityDate: "2026-11-10",
    compatibilityFlags: ["nodejs_compat"],
    // The owner object streams model responses and builds the list; a long stream can reach the
    // 30 s platform default while it is open. Give it headroom, not an unbounded allowance: the
    // stored-list churn is bounded in agent.ts, and moving the stream off this object is the
    // structural follow-up.
    limits: { cpuMs: 120_000 },
    env: {
      ASSETS: bindings.assets(),
      SCREENSHOTS: bindings.r2({ name: screenshotsBucket.name }),
      PR_SCREENSHOTS: bindings.r2({ name: prScreenshotsBucket.name }),
      PR_SCREENSHOTS_URL: bindings.text(access.PR_SCREENSHOTS_URL ?? ""),
      DEPENDENCY_CACHE: bindings.r2({ name: dependencyCacheBucket.name }),
      BROWSER: bindings.browser(),
      ACCESS_TEAM_DOMAIN: bindings.text(access.ACCESS_TEAM_DOMAIN),
      ACCESS_AUD: bindings.text(access.ACCESS_AUD),
      ACCESS_LOCAL_DEV: bindings.text("false"),
      AGENT: bindings.durableObject({ worker: workerName, exportName: "Agent" }),
      GITHUB_INBOX: bindings.durableObject({ worker: workerName, exportName: "GitHubInbox" }),
      AUTH: bindings.durableObject({ worker: workerName, exportName: "Auth" }),
      PROJECTS: bindings.durableObject({ worker: workerName, exportName: "Projects" }),
      SEARCH: bindings.durableObject({ worker: workerName, exportName: "TranscriptSearch" }),
      SANDBOX: bindings.durableObject({ worker: workerName, exportName: "Sandbox" }),
      CLAUDE_CODE: bindings.durableObject({ worker: workerName, exportName: "ClaudeCode" }),
    },
    exports: {
      GitHubIngress: exports.worker(),
      SlackIngress: exports.worker(),
      AutomationIngress: exports.worker(),
      WorkspaceOutbound: exports.worker(),
      PreviewOutbound: exports.worker(),
      PreviewSocketIngress: exports.worker(),
      SandboxOutbound: exports.worker(),
      ClaudeCodeOutbound: exports.worker(),
      Agent: exports.durableObject({ storage: "sqlite" }),
      GitHubInbox: exports.durableObject({ storage: "sqlite" }),
      Auth: exports.durableObject({ storage: "sqlite" }),
      Projects: exports.durableObject({ storage: "sqlite" }),
      TranscriptSearch: exports.durableObject({ storage: "sqlite" }),
      Sandbox: exports.durableObject({ storage: "sqlite", container: sandbox }),
      ClaudeCode: exports.durableObject({ storage: "sqlite", container: claudeCode }),
    },
    observability: { enabled: true, issues: { enabled: true } },
  },
  containers: [sandbox, claudeCode],
});
