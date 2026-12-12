import { expect, test, type Page } from "./browser";
import type { Message } from "../../src/transcript";
import { sessionNoticeMessage } from "../../src/child-report-message";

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

const at = Date.now() - 10 * 60_000;

const SUMMARY = [
  "## Goal",
  "Ship the savings dashboard for the sample storefront.",
  "",
  "## Next Steps",
  "1. Add a loading skeleton.",
  "2. Re-run the browser checks.",
].join("\n");

type Entry = { id: number; kind: string; model: (typeof Message.Type)[] };

function transcript(): Entry[] {
  const entries: Entry[] = [
    {
      id: 1,
      kind: "pi.compaction",
      model: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${SUMMARY}\n</summary>`,
            },
          ],
          timestamp: at,
        },
      ],
    },
    {
      id: 2,
      kind: "pi.user",
      model: [
        {
          role: "user",
          content: sessionNoticeMessage({
            from: "7p4k2m9x1r3d",
            relation: "The session",
            message: "The totals card shows the three columns; the empty state is next.",
          }),
          timestamp: at + 1_000,
        },
      ],
    },
    {
      id: 3,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: "Noted: the empty state is next.",
          stopReason: "stop",
          timestamp: at + 2_000,
        },
      ],
    },
  ];

  for (let turn = 0; turn < 3; turn++) {
    const startedAt = at + 3_000 + turn * 10_000;
    const lines = Array.from({ length: 8 }, (_, line) => `Answer ${turn}, line ${line}.`);

    entries.push({
      id: entries.length + 1,
      kind: "pi.user",
      model: [{ role: "user", content: `Question ${turn}`, timestamp: startedAt }],
    });
    entries.push({
      id: entries.length + 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: lines.join("\n\n"),
          stopReason: "stop",
          timestamp: startedAt + 1_000,
        },
      ],
    });
  }

  return entries;
}

async function open(page: Page, width: number, height: number) {
  const entries = transcript();

  await page.setViewportSize({ width, height });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/sessions")
      return route.fulfill({
        json: [
          {
            id: "summary",
            model: "gpt-6-sol",
            title: "Savings dashboard",
            repository: "",
            updatedAt: 1,
          },
        ],
      });

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/summary/events", (socket) =>
                                                                            
    socket.send(JSON.stringify({ entries, docs: {} })),
  );
  await page.goto("/", { waitUntil: "networkidle" });
  await expect(page.getByText("Question 2", { exact: true })).toBeVisible();
}

const compactionNotice = (page: Page) => page.locator('details[aria-label="conversation summary"]');

const noticeBody = (page: Page) => compactionNotice(page).locator(".scheduled-body");

const noticeStyle = (page: Page) =>
  page.evaluate(() => {
    const read = (selector: string) => {
      const summary = document.querySelector<HTMLElement>(`${selector} > summary`)!;
      const style = getComputedStyle(summary);
      const box = summary.getBoundingClientRect();

      return {
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
        padding: style.padding,
        border: `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`,
        radius: style.borderRadius,
        color: style.color,
        background: style.backgroundColor,
        height: Math.round(box.height * 100) / 100,
        detailsWidth:
          Math.round(summary.closest("details")!.getBoundingClientRect().width * 100) / 100,
      };
    };

    return {
      compaction: read('details[aria-label="conversation summary"]'),
      session: read('details[aria-label="session message"]'),
    };
  });

test("keeps a compaction summary behind a notice, out of the turn navigation", async ({ page }) => {
  await open(page, 1280, 800);

  const notice = compactionNotice(page);
  const body = noticeBody(page);

  await expect(notice).toHaveCount(1);
  await expect(notice.locator("summary")).toContainText("Earlier conversation summarised");
                                                                      
  await expect(body).not.toBeVisible();
  await expect(notice).not.toHaveAttribute("open", "");

  const style = await noticeStyle(page);
  expect(style.compaction).toEqual(style.session);

  await expect(page.getByText("You", { exact: true })).toHaveCount(3);

  await expect(page.locator('[data-turn="1-0"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Jump to a message" })).toBeVisible();
                                                                  
  await expect(page.locator(".turn-tick")).toHaveCount(4);

  await notice.locator("summary").click();
  await expect(body).toBeVisible();
  await expect(body).toContainText("Ship the savings dashboard for the sample storefront.");
  await expect(body).toContainText("Add a loading skeleton.");
  await expect(body).not.toContainText("compacted into the following summary");
  await expect(body).not.toContainText("<summary>");
  await expect(notice).toHaveAttribute("open", "");

  await page.press("Enter");
  await expect(body).not.toBeVisible();
  await page.press("Space");
  await expect(body).toBeVisible();

  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByText("Question 2", { exact: true })).toBeVisible();
  await expect(noticeBody(page)).not.toBeVisible();
});

test("treats a compaction notice as its siblings on a phone, without sideways scroll", async ({
  page,
}) => {
  await open(page, 390, 844);

  const notice = compactionNotice(page);
  const body = noticeBody(page);

  await expect(notice).toHaveCount(1);
  await expect(body).not.toBeVisible();

  const style = await noticeStyle(page);
  expect(style.compaction).toEqual(style.session);

  await notice.locator("summary").click();
  await expect(body).toBeVisible();
  await expect(body).toContainText("Ship the savings dashboard for the sample storefront.");

  const overflow = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".conversation-scroll")!;

    return {
      scroller: scroller.scrollWidth,
      scrollerWidth: scroller.clientWidth,
      page: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    };
  });

  expect(overflow.scroller).toBeLessThanOrEqual(overflow.scrollerWidth + 1);
  expect(overflow.page).toBeLessThanOrEqual(overflow.viewport);

  await page.press("Enter");
  await expect(body).not.toBeVisible();
});
