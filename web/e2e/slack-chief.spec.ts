import { expect, test } from "./browser";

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

const CHANNEL = "#engineering-announcements-and-releases";

/** The chief's transcript: a Slack DM, a channel mention and a message typed in the web app. */
function entries(start: number) {
  const answer = (id: number, text: string, at: number) => ({
    id,
    kind: "pi.assistant",
    model: [
      { role: "assistant", content: [{ type: "text", text }], timestamp: at, stopReason: "stop" },
    ],
  });

  return [
    {
      id: 1,
      kind: "app.slack",
      data: {
        channel: "D0DM",
        threadTs: "1.1",
        ts: "1.1",
        userId: "U012ABCDEF",
        name: "Ada Lovelace",
        place: "DM",
      },
      model: [
        {
          role: "user",
          content:
            "[Slack message from Ada Lovelace (<@U012ABCDEF>) in a DM]\n\nCan you check why the nightly build failed?",
          timestamp: start,
        },
      ],
    },
    answer(2, "A worker is on it.", start + 60_000),
    {
      id: 3,
      kind: "app.slack",
      data: {
        channel: "C0CHAN",
        threadTs: "2.2",
        ts: "2.2",
        userId: "U034GHIJKL",
        name: "Grace Hopper",
        place: CHANNEL,
      },
      model: [
        {
          role: "user",
          content: `[Slack message from Grace Hopper (<@U034GHIJKL>) in ${CHANNEL}]\nOther people in this channel can read your reply.\n\nWhat shipped this week?`,
          timestamp: start + 5 * 60_000,
        },
      ],
    },
    answer(4, "Three pull requests merged.", start + 6 * 60_000),
    {
      id: 5,
      kind: "pi.user",
      model: [
        {
          role: "user",
          content: "Summarise what Slack asked today",
          timestamp: start + 10 * 60_000,
        },
      ],
    },
    answer(6, "Two questions, both handled.", start + 11 * 60_000),
  ];
}

test("labels the chief's Slack messages with who sent them and where, without the model header", async ({
  page,
}) => {
  const start = Date.now() - 20 * 60_000;

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    if (path === "/api/sessions")
      return route.fulfill({
        json: [
          {
            id: "chief",
            model: "claude-opus-5-5",
            title: "Chief of staff",
            repository: "",
            updatedAt: 1,
            chief: true,
          },
        ],
      });

    if (path.endsWith("/scheduled"))
      return route.fulfill({ json: { now: new Date().toISOString(), scheduled: [] } });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/chief/events", (socket) =>
    socket.send(JSON.stringify({ entries: entries(start), docs: { "pi.live": {} } })),
  );

  for (const size of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await page.goto("/session/chief", { waitUntil: "networkidle" });

    const prompts = page.getByRole("article", { name: "user message" });
    await expect(prompts).toHaveCount(3);
    await expect(prompts.nth(0)).toContainText("From Slack · Ada Lovelace · DM");
    await expect(prompts.nth(0)).toContainText("Can you check why the nightly build failed?");
    await expect(prompts.nth(1)).toContainText(`From Slack · Grace Hopper · ${CHANNEL}`);
    await expect(prompts.nth(2)).toContainText("You");

    // The header and channel note are for the model only.
    await expect(page.getByText("[Slack message from", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Other people in this channel", { exact: false })).toHaveCount(0);

    // A long channel name is cut short instead of widening the row past the bubble.
    const fits = await prompts
      .nth(1)
      .locator(".prompt-origin")
      .evaluate((element) => {
        const meta = element.parentElement!.getBoundingClientRect();
        const article = element.closest("article")!.getBoundingClientRect();

        return meta.right <= article.right + 1 && meta.left >= article.left - 1;
      });

    expect(fits).toBe(true);
  }
});
