import type { Live, Message } from "../../src/transcript";
import { ciWaitMessage } from "../../src/ci-wait-message";
import { INTERRUPT_NOTE_BLOCK } from "../../src/interrupt-message";
import { expect, test, type Page, type WebSocketRoute } from "./browser";

// A turn that ends without a reply of its own: its work log opens by itself, and nothing claims
// the agent "finished without a final reply" (that notice is gone). A steer or a wake starts a new
// turn without a notice on the one before. Fixture-backed: the transcript is the only thing the
// browser sees.

const signedIn = {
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
};

const SESSION = {
  id: "reply",
  model: "gpt-6-sol",
  title: "Final reply",
  repository: "",
  updatedAt: 1,
};

type Entry = { id: number; kind: string; model: (typeof Message.Type)[] };

/** The arguments these fixtures' tool calls carry. */
type ToolArguments = {
  command?: string;
  path?: string;
  repository?: string;
  number?: number;
};

const start = Date.now() - 10 * 60_000;

const user = (id: number, content: string, minutes: number): Entry => ({
  id,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: start + minutes * 60_000 }],
});

/** One assistant message with a tool call, and the tool's result, in a single transcript entry. */
const worked = (
  id: number,
  name: string,
  args: ToolArguments,
  output: string,
  minutes: number,
): Entry => ({
  id,
  kind: "pi.message",
  model: [
    {
      role: "assistant",
      timestamp: start + minutes * 60_000,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: `call_${id}`, name, arguments: args }],
    },
    {
      role: "toolResult",
      timestamp: start + minutes * 60_000 + 1_000,
      toolCallId: `call_${id}`,
      toolName: name,
      content: [{ type: "text", text: output }],
    },
  ],
});

/** A final assistant reply. */
const reply = (id: number, text: string, minutes: number): Entry => ({
  id,
  kind: "pi.message",
  model: [
    {
      role: "assistant",
      timestamp: start + minutes * 60_000,
      stopReason: "stop",
      content: [{ type: "text", text }],
    },
  ],
});

/** Opens a session streamed from `entries`, and returns a way to push a newer snapshot. */
async function open(page: Page, entries: Entry[], live: typeof Live.Type = {}) {
  let socket: WebSocketRoute | undefined;

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: [SESSION] });

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/reply/events", (route) => {
    socket = route;
    route.send(JSON.stringify({ entries, docs: { "pi.live": live } }));
  });
  await page.goto("/", { waitUntil: "networkidle" });

  return (next: Entry[], nextLive: typeof Live.Type = live) =>
    socket!.send(JSON.stringify({ entries: next, docs: { "pi.live": nextLive } }));
}

/** What the deleted notice said: no fixture should ever render it. */
const noMissingReplyNotice = (page: Page) =>
  expect(page.getByText("The agent finished without a final reply", { exact: false })).toHaveCount(
    0,
  );

test("a settled tool-only turn opens its work log without a missing-reply notice", async ({
  page,
}) => {
  const prompt = user(1, "Run the tests", 0);
  const first = worked(2, "shell", { command: "pnpm test" }, "3 tests passed", 1);
  const push = await open(page, [prompt, first]);

  await expect(page.getByRole("article", { name: "user message" })).toContainText("Run the tests");
  await expect(page.getByRole("article", { name: "assistant message" })).toHaveCount(0);
  await noMissingReplyNotice(page);

  const log = page.locator("details.work-log");

  await expect(log).toHaveCount(1);
  // Opened by itself: there is no reply to read, so nothing the agent wrote is hidden.
  await expect(log).toHaveJSProperty("open", true);
  await expect(log.locator("> summary")).toContainText("Worked");
  await expect(log.locator("> summary")).toContainText("1 step");

  // From then on it is the owner's choice, kept across the next snapshot of the same turn.
  await log.locator("> summary").click();
  await expect(log).toHaveJSProperty("open", false);
  push([prompt, first, worked(3, "shell", { command: "pnpm lint" }, "Lint clean", 2)]);
  await expect(log.locator("> summary")).toContainText("2 steps");
  await expect(log).toHaveJSProperty("open", false);
  await noMissingReplyNotice(page);
});

test("a steer starts a new turn without a notice on the tool-only turn before it", async ({
  page,
}) => {
  const prompt = user(1, "Run the tests", 0);
  const tests = worked(2, "shell", { command: "pnpm test" }, "3 tests passed", 1);
  // Sent while the run was working: it joins at the next step boundary as a user message of its
  // own, without the interrupt note, so the turn before it was not stopped.
  const steer = user(3, "Also check the logs", 2);
  const logs = worked(4, "shell", { command: "ls logs" }, "debug.log", 3);

  await open(page, [prompt, tests, steer, logs, reply(5, "The logs look clean.", 4)]);

  const prompts = page.getByRole("article", { name: "user message" });

  await expect(prompts).toHaveCount(2);
  await expect(prompts.nth(1)).toContainText("Also check the logs");
  // The same run carried on: the second turn has the answer, the first has none of its own.
  await expect(page.getByRole("article", { name: "assistant message" })).toContainText(
    "The logs look clean.",
  );
  await expect(page.locator("details.work-log").first()).toHaveJSProperty("open", true);
  await expect(page.locator(".interrupted-notice")).toHaveCount(0);
  await noMissingReplyNotice(page);
});

test("a wake-up starts a new turn without a notice on the tool-only turn before it", async ({
  page,
}) => {
  const prompt = user(1, "Push the fix and wait for CI", 0);

  const waited = worked(
    2,
    "wait_for",
    { repository: "octocat/project", number: 8 },
    JSON.stringify({ id: "22", waiting_on: "octocat/project#8 checks" }),
    1,
  );

  // The wake-up is written for the model; the web app shows its outcome as a notice.
  const wake = user(
    3,
    ciWaitMessage("22", {
      outcome: "failed",
      headline: "PR #8: 1 failed",
      detail: "lint failed on aaaaaaa",
      prompt: "Fix the lint failure and push again.",
    }),
    2,
  );

  const fixed = worked(4, "edit_file", { path: "src/lint.ts" }, "Edited", 3);

  await open(page, [prompt, waited, wake, fixed, reply(5, "Fixed the unused import.", 4)]);

  await expect(page.getByRole("group", { name: "CI wait result" })).toBeVisible();
  await expect(page.locator("details.work-log").first()).toHaveJSProperty("open", true);
  await expect(page.getByRole("article", { name: "assistant message" })).toContainText(
    "Fixed the unused import.",
  );
  await noMissingReplyNotice(page);
});

test("stopped, failed and interrupted turns keep their own messages", async ({ page }) => {
  const stopped = {
    id: 4,
    kind: "pi.message",
    model: [{ role: "assistant", content: [], stopReason: "aborted", timestamp: start + 90_000 }],
  };

  const failed = {
    id: 8,
    kind: "pi.message",
    model: [
      {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "The model request failed with 529.",
        timestamp: start + 200_000,
      },
    ],
  };

  await open(page, [
    user(1, "Run the tests", 0),
    worked(2, "shell", { command: "pnpm test" }, "3 tests passed", 1),
    stopped,
    user(5, "Try the build", 3),
    worked(6, "shell", { command: "pnpm build" }, "Built", 4),
    failed,
    user(9, "Stop and read the issue", 6),
    worked(10, "shell", { command: "cat issue.md" }, "An issue", 7),
    // "Interrupt and send now" cut that turn short to deliver this one.
    user(12, `Actually, fix the docs\n\n${INTERRUPT_NOTE_BLOCK}`, 8),
  ]);

  await expect(page.getByText("Agent stopped")).toBeVisible();
  await expect(
    page.getByText("The model response ended before completing an answer."),
  ).toBeVisible();
  await expect(page.getByText("Task ended without an answer")).toBeVisible();
  await expect(page.getByText("The model request failed with 529.")).toBeVisible();
  await expect(page.getByText("Interrupted to send your next message.")).toBeVisible();
  // The failed turn is the only alert; the stopped and interrupted ones are statuses.
  await expect(page.getByRole("alert")).toHaveCount(1);
  await noMissingReplyNotice(page);
});
