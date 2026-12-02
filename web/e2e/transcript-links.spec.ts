import { expect, test, type Page } from "./browser";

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

const start = Date.now() - 60_000;

const entries = [
  {
    id: 1,
    kind: "pi.user",
    model: [
      {
        role: "user",
        content: "Look at [the docs](https://example.com/docs) first",
        timestamp: start,
      },
    ],
  },
  {
    id: 2,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: [
              "Opened [the pull request](https://github.com/octocat/project/pull/7).",
              "",
              "Logs are at https://example.com/logs and the child is [session 42](/session/42).",
              "",
              "The CI passed.[^1]",
              "",
              "[^1]: It took three runs.",
            ].join("\n"),
          },
        ],
        timestamp: start + 1000,
        stopReason: "stop",
      },
    ],
  },
];

async function open(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    if (path === "/api/sessions")
      return route.fulfill({
        json: [{ id: "links", model: "gpt-6-sol", title: "Links", repository: "", updatedAt: 1 }],
      });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/links/events", (socket) =>
    socket.send(JSON.stringify({ entries, docs: {} })),
  );
  await page.goto("/", { waitUntil: "networkidle" });
}

test("every link in the transcript opens in a new tab, same-origin session links included", async ({
  page,
}) => {
  await open(page);

  const links = [
    page.getByRole("link", { name: "the docs", exact: true }),
    page.getByRole("link", { name: "the pull request", exact: true }),
    page.getByRole("link", { name: "https://example.com/logs", exact: true }),
    page.getByRole("link", { name: "session 42", exact: true }),
  ];

  for (const link of links) {
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", /\bnoopener\b/);
    await expect(link).toHaveAttribute("rel", /\bnoreferrer\b/);
  }

  await expect(links[3]!).toHaveAttribute("href", "/session/42");

  // Footnote references and backlinks point into this document, so they stay in this tab.
  const footnotes = page.locator(".prose a[data-footnote-ref], .prose a[data-footnote-backref]");
  await expect(footnotes).toHaveCount(2);

  for (const footnote of [footnotes.first(), footnotes.last()]) {
    await expect(footnote).toHaveAttribute("href", /^#user-content-fn/);
    await expect(footnote).not.toHaveAttribute("target", "_blank");
  }
});
