import type { Live, Message } from "../../src/transcript";
import { expect, test, type Page, type WebSocketRoute } from "./browser";

// ask_owner puts a question to the owner and asks the model to repeat it in its reply. When the
// reply never comes, the question itself is shown where the answer would be: one successful call,
// in a settled turn that was neither stopped nor failed. Fixture-backed like the other specs.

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
  id: "ask",
  model: "gpt-6-sol",
  title: "Ask the owner",
  repository: "",
  updatedAt: 1,
};

type Entry = { id: number; kind: string; model: (typeof Message.Type)[] };

/** What ask_owner answers (agent.ts's askOwner). */
type AskAnswer = { ok: boolean; question?: string; error?: string; note?: string };

const start = Date.now() - 10 * 60_000;

const user = (id: number, content: string, minutes: number): Entry => ({
  id,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: start + minutes * 60_000 }],
});

/** An ask_owner call and its result in one entry: `answer` is what the tool answered. */
const asked = (id: number, question: string, answer: AskAnswer): Entry => ({
  id,
  kind: "pi.message",
  model: [
    {
      role: "assistant",
      timestamp: start + 60_000,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: `call_${id}`, name: "ask_owner", arguments: { question } }],
    },
    {
      role: "toolResult",
      timestamp: start + 61_000,
      toolCallId: `call_${id}`,
      toolName: "ask_owner",
      content: [{ type: "text", text: JSON.stringify(answer) }],
    },
  ],
});

const reply = (id: number, text: string): Entry => ({
  id,
  kind: "pi.message",
  model: [
    {
      role: "assistant",
      timestamp: start + 120_000,
      stopReason: "stop",
      content: [{ type: "text", text }],
    },
  ],
});

const QUESTION = "Should the cache use Postgres or SQLite?";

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
  await page.routeWebSocket("**/api/sessions/ask/events", (route) => {
    socket = route;
    route.send(JSON.stringify({ entries, docs: { "pi.live": live } }));
  });
  await page.goto("/", { waitUntil: "networkidle" });

  return (next: Entry[], nextLive: typeof Live.Type = live) =>
    socket!.send(JSON.stringify({ entries: next, docs: { "pi.live": nextLive } }));
}

test("an ask_owner turn with no reply shows its question once, once the turn has settled", async ({
  page,
}) => {
  const entries = [
    user(1, "Pick a database", 0),
    asked(2, QUESTION, {
      ok: true,
      question: QUESTION,
      note: "End your turn with it in your reply.",
    }),
  ];

  const push = await open(page, entries, { run: {} });

  // Still running: the question waits for the turn to settle.
  await expect(page.getByRole("article", { name: "question for you" })).toHaveCount(0);

  push(entries, {});

  const question = page.getByRole("article", { name: "question for you" });

  await expect(question).toHaveCount(1);
  await expect(question).toContainText("Question for you");
  await expect(question).toContainText(QUESTION);
  // Shown where the reply would be, not as a reply, and exactly once in the conversation.
  await expect(page.getByRole("article", { name: "assistant message" })).toHaveCount(0);
  await expect(page.getByText(QUESTION, { exact: true })).toHaveCount(1);
  // The work log still opens by itself: there is no reply of the turn's own to read.
  await expect(page.locator("details.work-log")).toHaveJSProperty("open", true);
});

test("a reply after ask_owner is shown alone, not alongside the question", async ({ page }) => {
  await open(page, [
    user(1, "Pick a database", 0),
    asked(2, QUESTION, { ok: true, question: QUESTION }),
    reply(3, `I need a decision: ${QUESTION}`),
  ]);

  await expect(page.getByRole("article", { name: "assistant message" })).toContainText(
    `I need a decision: ${QUESTION}`,
  );
  await expect(page.getByRole("article", { name: "question for you" })).toHaveCount(0);
  await expect(page.getByText(QUESTION, { exact: true })).toHaveCount(0);
  // A settled turn with an answer leaves the work log folded.
  await expect(page.locator("details.work-log")).toHaveJSProperty("open", false);
});

test("a refused ask_owner shows no question", async ({ page }) => {
  await open(page, [
    user(1, "Pick a database", 0),
    asked(2, QUESTION, {
      ok: false,
      error:
        "This is a spawned session: hand the question to your parent session with send_to_session instead.",
    }),
  ]);

  await expect(page.getByRole("article", { name: "question for you" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "assistant message" })).toHaveCount(0);
  await expect(page.locator("details.work-log")).toHaveJSProperty("open", true);
});

test("a stopped ask_owner turn does not come back as a question after the next prompt", async ({
  page,
}) => {
  const entries = [
    user(1, "Pick a database", 0),
    asked(2, QUESTION, { ok: true, question: QUESTION }),
  ];

  const push = await open(page, entries, { runFailure: { first: 1, reason: "aborted" } });

  // Stopped before a reply: the turn shows its stop, not its question.
  await expect(page.getByText("Agent stopped")).toBeVisible();
  await expect(page.getByRole("article", { name: "question for you" })).toHaveCount(0);

  // The owner moves on. The next prompt clears the live run failure, but the old turn's question
  // must not come back: nothing durable tells that stop apart from a turn that ended after its call.
  push([...entries, user(3, "Skip staging for now.", 1)], {});

  await expect(page.getByText("Skip staging for now.")).toBeVisible();
  await expect(page.getByRole("article", { name: "question for you" })).toHaveCount(0);
});

test("a stopped or failed turn shows its own message, not the question it asked", async ({
  page,
}) => {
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
    user(1, "Pick a database", 0),
    asked(2, QUESTION, { ok: true, question: QUESTION }),
    stopped,
    user(5, "Pick again", 3),
    asked(6, QUESTION, { ok: true, question: QUESTION }),
    failed,
  ]);

  await expect(page.getByRole("article", { name: "question for you" })).toHaveCount(0);
  await expect(page.getByText("Agent stopped")).toBeVisible();
  await expect(page.getByText("Task ended without an answer")).toBeVisible();
  await expect(page.getByText("The model request failed with 529.")).toBeVisible();
});
