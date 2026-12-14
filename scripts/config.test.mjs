import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { sandboxTestConfig } from "./sandbox-config.ts";
import { instructionsBucket } from "../infra/instructions.ts";
import config from "../cloudflare.config.ts";

test("builds production Workers explicitly before prebuilt deployment or dry runs", async () => {
  const root = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

  const ingress = JSON.parse(
    await readFile(new URL("../ingress/package.json", import.meta.url), "utf8"),
  );

  assert.equal(
    root.scripts.deploy,
    "node scripts/push-container-images.ts && DOLLY_PREBUILT_IMAGES=1 vp -C . build && cf deploy --prebuilt",
  );
  assert.equal(
    root.scripts.build,
    "vp -C . build && cf deploy --prebuilt --dry-run && pnpm --dir ingress run build && pnpm --dir ingress exec cf deploy --prebuilt --dry-run",
  );
  assert.equal(ingress.scripts.build, "vp build");
  assert.equal(ingress.scripts.deploy, "pnpm run build && cf deploy --prebuilt");
});

test("instruction storage binds a private bucket with no expiry lifecycle", () => {
  assert.deepEqual(config.worker.env.INSTRUCTIONS, { type: "r2", name: "dolly-instructions" });
  assert.equal(instructionsBucket.publicAccess, false);
  assert.equal(instructionsBucket.lifecycleRules, undefined);
});

test("typed Cloudflare config keeps SQLite namespaces and the sandbox image", () => {
  const { worker, containers } = config;
  assert.equal(worker.name, "dolly");
  assert.equal(worker.entrypoint, "./src/worker.ts");
  assert.deepEqual(worker.assets, { runWorkerFirst: true });
  assert.equal(worker.env.ASSETS.type, "assets");
  assert.deepEqual(worker.compatibilityFlags, ["nodejs_compat"]);
  assert.ok(Object.values(worker.env).every((binding) => binding.type !== "artifacts"));
  assert.equal(worker.exports.WorkspaceOutbound.type, "worker");
  assert.equal(worker.exports.PreviewOutbound.type, "worker");

  assert.equal(worker.exports.SandboxOutbound.type, "worker");
  assert.equal(worker.env.BROWSER.type, "browser");
  assert.equal(worker.previewUrls, false);
  assert.equal(worker.env.ACCESS_LOCAL_DEV.value, "false");

  assert.equal(worker.env.DEV_SIGNED_IN, undefined);
  assert.equal(worker.env.ACCESS_TEAM_DOMAIN.type, "text");
  assert.equal(worker.env.ACCESS_AUD.type, "text");
  assert.equal(worker.env.CODEX_MODEL, undefined);
  assert.deepEqual(worker.env.AGENT, {
    type: "durable-object",
    worker: worker.name,
    exportName: "Agent",
  });
  assert.deepEqual(worker.env.AUTH, {
    type: "durable-object",
    worker: worker.name,
    exportName: "Auth",
  });
  assert.equal(worker.exports.Auth.storage, "sqlite");
  assert.deepEqual(worker.env.PROJECTS, {
    type: "durable-object",
    worker: worker.name,
    exportName: "Projects",
  });
  assert.equal(worker.exports.Projects.storage, "sqlite");
  assert.deepEqual(worker.env.SEARCH, {
    type: "durable-object",
    worker: worker.name,
    exportName: "TranscriptSearch",
  });
  assert.equal(worker.exports.TranscriptSearch.storage, "sqlite");
  assert.deepEqual(worker.env.SANDBOX, {
    type: "durable-object",
    worker: worker.name,
    exportName: "Sandbox",
  });
  assert.equal(worker.exports.Agent.storage, "sqlite");
  assert.equal(worker.exports.Sandbox.storage, "sqlite");
  assert.equal(containers.length, 2);
  assert.equal(containers[0].name, "dolly-sandbox");
  assert.equal(worker.exports.Sandbox.container, containers[0]);
  assert.equal(containers[0].schedulingPolicy, "durable-object");
  assert.deepEqual(containers[0].images, { sandbox: { dockerfile: "./Dockerfile" } });

  assert.equal(containers[1].name, "dolly-claude-code");
  assert.equal(worker.exports.ClaudeCode.container, containers[1]);
  assert.equal(worker.exports.ClaudeCode.storage, "sqlite");
  assert.deepEqual(containers[1].images, {
    claude: { dockerfile: "./claude-bridge/Dockerfile" },
  });
  assert.deepEqual(worker.env.CLAUDE_CODE, {
    type: "durable-object",
    worker: worker.name,
    exportName: "ClaudeCode",
  });
});

test("the Claude Code container starts on the standard-3 instance type", async () => {
  const { CLAUDE_CODE_INSTANCE_TYPE } = await import("../src/container-instances.ts");

  assert.equal(CLAUDE_CODE_INSTANCE_TYPE, "standard-3");

  const source = await readFile(new URL("../src/claude-code.ts", import.meta.url), "utf8");
  assert.match(source, /instance: CLAUDE_CODE_INSTANCE_TYPE,/);
});

test("the sandbox test adapter retains the typed config's container link and image", async () => {
  const path = await sandboxTestConfig();
  const generated = JSON.parse(await readFile(path, "utf8"));
  assert.equal(generated.main, "./src/index.ts");
  assert.equal(generated.exports.Sandbox.container, config.containers[0].name);
  assert.equal(generated.exports.Sandbox.storage, "sqlite");
  assert.equal(generated.containers.length, 1);
  assert.equal(generated.exports.ClaudeCode.container, undefined);
  assert.equal(generated.containers[0].scheduling_policy, "durable_object");
  assert.deepEqual(generated.containers[0].images, config.containers[0].images);
  assert.deepEqual(
    generated.durable_objects.bindings.map(({ name, class_name }) => [name, class_name]),
    [
      ["AGENT", "Agent"],
      ["GITHUB_INBOX", "GitHubInbox"],
      ["AUTH", "Auth"],
      ["PROJECTS", "Projects"],
      ["SEARCH", "TranscriptSearch"],
      ["SANDBOX", "Sandbox"],
      ["CLAUDE_CODE", "ClaudeCode"],
    ],
  );
});

test("public ingress binds only the private GitHub, Slack, automation and preview WebSocket entrypoints and has no credentials or Durable Object binding", async () => {
  const { default: ingress } = await import("../ingress/cloudflare.config.ts");
  assert.equal(ingress.worker.name, "dolly-ingress");
  assert.equal(ingress.worker.entrypoint, "../src/ingress.ts");
  assert.equal(ingress.worker.previewUrls, false);
  assert.deepEqual(Object.keys(ingress.worker.env), [
    "INGRESS",
    "SLACK",
    "AUTOMATIONS",
    "PREVIEWS",
  ]);
  assert.deepEqual(ingress.worker.env.INGRESS, {
    type: "worker",
    worker: config.worker.name,
    exportName: "GitHubIngress",
  });
  assert.equal(config.worker.exports.GitHubIngress.type, "worker");
  assert.deepEqual(ingress.worker.env.SLACK, {
    type: "worker",
    worker: config.worker.name,
    exportName: "SlackIngress",
  });
  assert.equal(config.worker.exports.SlackIngress.type, "worker");
  assert.deepEqual(ingress.worker.env.AUTOMATIONS, {
    type: "worker",
    worker: config.worker.name,
    exportName: "AutomationIngress",
  });
  assert.equal(config.worker.exports.AutomationIngress.type, "worker");

  assert.deepEqual(ingress.worker.env.PREVIEWS, {
    type: "worker",
    worker: config.worker.name,
    exportName: "PreviewSocketIngress",
  });
  assert.equal(config.worker.exports.PreviewSocketIngress.type, "worker");

  assert.equal(ingress.worker.observability.redactQueryString, true);
});

test("the deployed entrypoint re-exports every declared export", async () => {
  const source = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");
  const block = source.match(/export \{([^}]*)\} from "\.\/index";/);
  assert.ok(
    block,
    'src/worker.ts should re-export its entrypoints in one export { ... } from "./index" block',
  );

  const exported = new Set(
    block[1]
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );

  for (const name of Object.keys(config.worker.exports)) assert.ok(exported.has(name), name);
});
