import * as Schema from "effect/Schema";
import { expect, test } from "./browser";
import type { SavedSession } from "../src/lib/api";

// The needs-attention dot (src/attention.ts) on workspace, worker and orchestrator rows, against
// fixture sessions: the server decides attention; the sidebar rolls it up and clears it on open.

const Update = Schema.Struct({ seen: Schema.optional(Schema.Number) });

const now = Date.now();
const shots = process.env.SCREENSHOT_DIR;
const base = { model: "gpt-6-sol", repository: "octocat/project", archived: false };
const seenRequests: string[] = [];
const seenAt = new Map<string, number>();

const fixtures = (): SavedSession[] => [
  {
    ...base,
    id: "chief",
    title: "Dolly",
    chief: true,
    repository: "",
    updatedAt: now - 86_400_000,
  },
  {
    ...base,
    id: "docs",
    title: "Fix the docs",
    updatedAt: now - 10_000,
    attention: { reason: "question", at: now - 10_000, detail: "Redirect the old page?" },
  },
  { ...base, id: "plain", title: "Recent work", updatedAt: now - 3_600_000 },
  // Running, with a worker whose pull request is ready: attention wins on the rolled-up row.
  {
    ...base,
    id: "api",
    title: "Own the public API",
    orchestrator: true,
    running: true,
    createdAt: now - 86_400_000,
    updatedAt: now - 60_000,
  },
  {
    ...base,
    id: "rate",
    parentId: "api",
    title: "Add rate limit headers",
    updatedAt: now - 30_000,
    pullRequest: {
      repository: "octocat/project",
      number: 42,
      url: "https://github.com/octocat/project/pull/42",
      state: "open",
    },
    attention: { reason: "pr_ready", at: now - 20_000 },
  },
  // Idle, needing the owner itself and through a failed worker.
  {
    ...base,
    id: "billing",
    title: "Own billing",
    orchestrator: true,
    createdAt: now - 2 * 86_400_000,
    updatedAt: now - 120_000,
    attention: { reason: "question", at: now - 50_000, detail: "Which currency first?" },
  },
  {
    ...base,
    id: "ledger",
    parentId: "billing",
    title: "Fix invoice rounding",
    updatedAt: now - 90_000,
    attention: { reason: "failed", at: now - 90_000, detail: "model_error: 529 overloaded" },
  },
];

let sessions = fixtures();

test.beforeEach(async ({ page }) => {
  sessions = fixtures();
  seenRequests.length = 0;
  seenAt.clear();
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: sessions });

    if (path.startsWith("/api/sessions/") && request.method() === "PUT") {
      const id = path.split("/").at(-1) ?? "";
      const { seen } = Schema.decodeUnknownSync(Update)(request.postDataJSON());

      // As the server does: seen clears that session's attention only, not its workers'.
      if (seen !== undefined) {
        seenRequests.push(id);
        seenAt.set(id, seen);
        sessions = sessions.map((item) => {
          if (item.id !== id) return item;
          const { attention: _seen, ...rest } = item;

          return rest;
        });
      }

      return route.fulfill({ json: request.postDataJSON() });
    }

    if (path === "/api/settings/chief") return route.fulfill({ json: { name: "Dolly" } });

    if (path === "/api/auth")
      return route.fulfill({
        json: {
          github: {
            connected: true,
            owner: "octocat",
            appSlug: "dolly-test",
            installUrl: "https://github.com/apps/dolly-test/installations/new",
            settingsUrl: "https://github.com/settings/apps/dolly-test",
            ingress: null,
            senders: ["octocat"],
          },
          ownerClaimed: true,
          user: { login: "octocat" },
        },
      });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
});

test("shows the needs-attention dot on workspace, worker and orchestrator rows, and clears it on open", async ({
  page,
}) => {
  await page.goto("/feed");

  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  const orchestrators = page.getByRole("navigation", { name: "Orchestrators", exact: true });
  const docs = workspaces.locator(".workspace-row").filter({ hasText: "Fix the docs" });
  const plain = workspaces.locator(".workspace-row").filter({ hasText: "Recent work" });
  const api = orchestrators.locator(".workspace-row").filter({ hasText: "Own the public API" });
  const rate = orchestrators.locator(".workspace-child").filter({ hasText: "Add rate limit" });
  const billing = orchestrators.locator(".workspace-row").filter({ hasText: "Own billing" });
  const ledger = orchestrators.locator(".workspace-child").filter({ hasText: "invoice rounding" });

  // Orchestrators start collapsed: open both to see the dots on their workers.
  await orchestrators.getByRole("button", { name: "Show workers of Own the public API" }).click();
  await orchestrators.getByRole("button", { name: "Show workers of Own billing" }).click();

  // A workspace row: its question, with the question as the tooltip. Others show no dot.
  const question = docs.getByLabel("Needs you: question", { exact: true });
  await expect(question).toHaveCount(1);
  await expect(question).toHaveAttribute("title", "Needs you: question. Redirect the old page?");
  await expect(plain.getByLabel(/^Needs you/)).toHaveCount(0);

  // An orchestrator that is working still shows its worker's ready pull request: attention wins.
  await expect(
    api.getByLabel("Needs you: pull request ready to merge", { exact: true }),
  ).toHaveCount(1);
  await expect(api.getByLabel("Agent working", { exact: true })).toHaveCount(0);
  await expect(
    rate.getByLabel("Needs you: pull request ready to merge", { exact: true }),
  ).toHaveCount(1);

  // An idle orchestrator rolls up its own question and its worker's failure: the newest shows.
  await expect(billing.getByLabel("Needs you: question", { exact: true })).toHaveCount(1);
  await expect(ledger.getByLabel("Needs you: run failed", { exact: true })).toHaveCount(1);

  if (shots) await page.screenshot({ path: `${shots}/attention.png` });

  // Opening the worker sees it; its orchestrator, still running, goes back to working.
  await rate.click();
  await expect(rate.getByLabel(/^Needs you/)).toHaveCount(0);
  await expect(api.getByLabel("Agent working", { exact: true })).toHaveCount(1);
  expect(seenRequests).toEqual(["rate"]);
  // It acknowledges the attention it showed, so a newer one the list hadn't fetched would stay.
  expect(seenAt.get("rate")).toBe(now - 20_000);

  // Opening an orchestrator sees only its own: its failed worker still needs the owner.
  await billing.click();
  await expect(billing.getByLabel("Needs you: run failed", { exact: true })).toHaveCount(1);
  await expect(ledger.getByLabel("Needs you: run failed", { exact: true })).toHaveCount(1);
  expect(seenRequests).toEqual(["rate", "billing"]);

  // And a workspace's tab.
  await docs.click();
  await expect(docs.getByLabel(/^Needs you/)).toHaveCount(0);
  await expect(docs.getByLabel(/Pull request|No pull request|No repository/)).toHaveCount(1);
  expect(seenRequests).toEqual(["rate", "billing", "docs"]);

  // The server agrees, so a refetch keeps them cleared.
  await page.reload();
  await expect(rate.getByLabel(/^Needs you/)).toHaveCount(0);
  await expect(docs.getByLabel(/^Needs you/)).toHaveCount(0);
  await expect(ledger.getByLabel("Needs you: run failed", { exact: true })).toHaveCount(1);
});
