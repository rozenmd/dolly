import { test } from "vite-plus/test";
import { issueThread } from "../src/lib/issues";
import { CdpConnection } from "./browser/cdp";
import { expect } from "./browser/expect";
import { Page, sleep, type WebSocketRoute } from "./browser/page";
import { startTestWorker } from "./browser/setup";
import { captureState } from "./screens";
import { apiRequest, stageReplyFixtures, type ReplyFixtures } from "./issue-reply-fixtures";

/** A request id the re-arm body must carry. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const REARM = "**/api/projects/*/issues/*/comments/*/rearm";

async function dismissDialog(page: Page) {
  const close = page.locator('button[aria-label="Close dialog"]');
  let gone = 0;

  for (let attempt = 0; attempt < 60; attempt += 1) {
    if ((await close.count()) > 0) {
      gone = 0;
      await close.click().catch(() => {});
    } else {
      gone += 1;

      if (gone >= 5 && attempt >= 12) return;
    }

    await sleep(100);
  }
}

async function open(page: Page, path: string, ready: string) {
  await page.goto(path);
  await expect(page.locator(ready)).toBeVisible({ timeout: 15_000 });
  await dismissDialog(page);
}

/** Wait until `check` holds, or fail with the state waited for: the CDP harness has no poll. */
async function until(check: () => boolean, what: string, timeout = 10_000) {
  const deadline = Date.now() + timeout;

  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);

    await sleep(100);
  }
}

const issuePath = (code: string, key: string | number) => `/issues/${code}-${key}?project=${code}`;

/** `rgb(r, g, b)` to its WCAG relative luminance. */
function luminance(colour: string) {
  const channels = (colour.match(/[0-9.]+/g) ?? []).slice(0, 3).map(Number);

  // SAFETY: the caller passes a computed style's `rgb(r, g, b)`, so the first three numbers are
  // the channels; a value without them would have failed the measurement's own assertion.
  const [red, green, blue] = channels as [number, number, number];

  const channel = (value: number) => {
    const scaled = value / 255;

    return scaled <= 0.039_28 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };

  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
}

/** The WCAG contrast ratio of two painted `rgb(…)` colours. */
function contrast(foreground: string, background: string) {
  // SAFETY: sort() on exactly two numbers always leaves two entries.
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort(
    (left, right) => right - left,
  ) as [number, number];

  return (lighter + 0.05) / (darker + 0.05);
}

/** The comment box's sentence: its copy, 12px, its left edge against the textarea's, contrast. */
async function assertSentence(page: Page, sentence: string) {
  await expect(page.locator(".issue-reply-notice")).toHaveText(sentence);
  await page.setViewportSize({ width: 1440, height: 900 });

  const box = await page.locator(".issue-comment-box").evaluate((element) => {
    const textarea = element.querySelector("textarea");
    const notice = element.querySelector(".issue-reply-notice");

    if (!textarea || !notice) throw new Error("the sentence or the textarea is missing");

    const text = textarea.getBoundingClientRect();
    const line = notice.getBoundingClientRect();
    const style = getComputedStyle(notice);

    return {
      textareaLeft: text.left,
      textareaWidth: text.width,
      noticeLeft: line.left,
      noticeWidth: line.width,
      noticeHeight: line.height,
      lineHeight: Number.parseFloat(style.lineHeight),
      fontSize: style.fontSize,
      color: style.color,
      background: getComputedStyle(document.body).backgroundColor,
    };
  });

  const ratio = contrast(box.color, box.background);

  console.log(
    `SENTENCE left=${box.noticeLeft.toFixed(1)} textarea=${box.textareaLeft.toFixed(1)} ` +
      `width=${box.noticeWidth.toFixed(1)}/${box.textareaWidth.toFixed(1)} ` +
      `height=${box.noticeHeight.toFixed(1)} font=${box.fontSize} colour=${box.color} ` +
      `on=${box.background} contrast=${ratio.toFixed(2)}`,
  );

  expect(box.fontSize).toBe("12px");
  expect(box.noticeLeft).toBeCloseTo(box.textareaLeft, 1);
  expect(box.noticeHeight).toBeLessThanOrEqual(box.lineHeight + 1);
  expect(ratio).toBeGreaterThanOrEqual(4.5);

  // The textarea points at the sentence, so a screen reader reads who a reply wakes.
  await expect(page.locator("#issue-comment")).toHaveAttribute(
    "aria-describedby",
    "issue-reply-notice",
  );
}

/** One comment's delivery line: its copy, its left edge against the body's, Retry's phone height. */
async function assertDelivery(page: Page, line: string, comment = ".issue-comment:last-child") {
  await expect(page.locator(`${comment} .issue-reply-delivery`)).toContainText(line);

  const box = await page.locator(comment).evaluate((element) => {
    const body = element.querySelector("p");
    const delivery = element.querySelector(".issue-reply-delivery");
    const button = delivery?.querySelector("button");

    if (!body || !delivery || !button) throw new Error("the delivery line is missing");

    const comment = body.getBoundingClientRect();
    const status = delivery.getBoundingClientRect();
    const retry = button.getBoundingClientRect();
    const colour = getComputedStyle(delivery.querySelector(".error-text") ?? delivery);

    return {
      bodyLeft: comment.left,
      lineLeft: status.left,
      retryHeight: retry.height,
      retryText: button.textContent,
      color: colour.color,
      background: getComputedStyle(document.body).backgroundColor,
    };
  });

  console.log(
    `DELIVERY left=${box.lineLeft.toFixed(1)} body=${box.bodyLeft.toFixed(1)} ` +
      `retry=${box.retryHeight.toFixed(1)} colour=${box.color} contrast=${contrast(
        box.color,
        box.background,
      ).toFixed(2)}`,
  );

  expect(box.lineLeft).toBeCloseTo(box.bodyLeft, 1);
  expect(box.retryText).toBe("Retry");

  await page.setViewportSize({ width: 390, height: 844 });

  const phone = await page.locator(`${comment} .issue-reply-delivery button`).evaluate((button) => {
    const rect = button.getBoundingClientRect();

    return { width: rect.width, height: rect.height };
  });

  console.log(`RETRY 390 ${phone.width.toFixed(1)}x${phone.height.toFixed(1)}`);
  expect(phone.height).toBeGreaterThanOrEqual(44);

  await page.setViewportSize({ width: 1280, height: 900 });
}

test(
  "a human reply's delivery is explained, retried and shown against the real Worker",
  { timeout: 300_000 },
  async () => {
    const previous = process.env.DOLLY_DEV_SIGNED_IN;
    let worker: Awaited<ReturnType<typeof startTestWorker>>;
    let connection: CdpConnection | undefined;
    let page: Page | undefined;

    process.env.DOLLY_DEV_SIGNED_IN = "1";

    try {
      worker = await startTestWorker();
    } finally {
      if (previous === undefined) delete process.env.DOLLY_DEV_SIGNED_IN;
      else process.env.DOLLY_DEV_SIGNED_IN = previous;
    }

    const base = worker.url;
    const request = apiRequest(base);
    let fixtures: ReplyFixtures;

    try {
      fixtures = await stageReplyFixtures(base);

      const endpoint = process.env.BROWSER_WS_ENDPOINT;

      if (!endpoint) throw new Error("The browser suite did not provide a DevTools endpoint");

      connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);
      page = await Page.create(connection, process.env.E2E_PAGE_URL ?? worker.url, worker.url);

      await page.setViewportSize({ width: 1280, height: 900 });

      let projectSocket: WebSocketRoute | undefined;

      const currentProjectSocket = () => projectSocket;

      await page.routeWebSocket("**/api/projects/events", (socket) => {
        projectSocket = socket;
      });

      // 1. The sentence under the comment box, for each assignment.
      await open(page, issuePath(fixtures.owned.code, fixtures.owned.number), "#issue-comment");
      await assertSentence(page, "Your reply is sent to this project's session.");
      await captureState(page, "reply-sentence-session", ".issue-comment-box", { crop: "element" });

      await open(page, issuePath("GEN", fixtures.general.number), "#issue-comment");
      await assertSentence(page, "Your reply is sent to the chief of staff.");
      await captureState(page, "reply-sentence-chief", ".issue-comment-box", { crop: "element" });

      await open(page, issuePath(fixtures.none.code, fixtures.none.number), "#issue-comment");
      await assertSentence(page, "No session is assigned, so nobody is notified of your reply.");
      await captureState(page, "reply-sentence-none", ".issue-comment-box", { crop: "element" });

      // 2. The two delivery states the real alarm reaches.
      await assertDelivery(page, "Not delivered: no session is assigned to this project.");
      await captureState(page, "reply-delivery-unassigned", ".issue-comment:last-child", {
        crop: "element",
      });

      await open(page, issuePath(fixtures.gone.code, fixtures.gone.number), "#issue-comment");
      await assertDelivery(page, "Not delivered: the project's session no longer exists.");
      await captureState(page, "reply-delivery-missing", ".issue-comment:last-child", {
        crop: "element",
      });

      // 3. `gave-up` is the real state of a reply after 24 h, and a value this build does not know
      // is a newer server's: only the issue GET is staged for those two, from the Worker's answer.
      const gonePattern = `**/api/projects/${fixtures.gone.code}/issues/${fixtures.gone.number}`;
      let stagedDelivery: string | undefined = "gave-up";

      await page.route(gonePattern, async (route) => {
        // SAFETY: the Worker's own issue answer; this spec mutates only the fixture comment's
        // `delivery` before handing the same text back, and never reads another field.
        const answer = JSON.parse(
          await request(`/projects/${fixtures.gone.code}/issues/${fixtures.gone.number}`),
        ) as { comments: { id: number; delivery?: string }[] };

        for (const entry of answer.comments)
          if (entry.id === fixtures.gone.comment) entry.delivery = stagedDelivery;

        await route.fulfill({ json: answer });
      });

      await open(page, issuePath(fixtures.gone.code, fixtures.gone.number), "#issue-comment");
      await assertDelivery(page, "Not delivered: the session could not be reached.");
      await captureState(page, "reply-delivery-gave-up", ".issue-comment:last-child", {
        crop: "element",
      });

      stagedDelivery = "paused";
      await open(page, issuePath(fixtures.gone.code, fixtures.gone.number), "#issue-comment");
      await assertDelivery(page, "Not delivered: the project is archived or the tracker is off.");
      await captureState(page, "reply-delivery-paused", ".issue-comment:last-child", {
        crop: "element",
      });

      stagedDelivery = "deferred-by-a-newer-server";
      await open(page, issuePath(fixtures.gone.code, fixtures.gone.number), "#issue-comment");
      await assertDelivery(page, "Not delivered.");
      await page.unroute(gonePattern);

      // 4. Retry: the POST is held once so "Retrying…" is observable, then forwarded for real.
      let releaseRearm!: () => void;
      let rearmStarted!: () => void;

      const rearmGate = new Promise<void>((resolve) => {
        releaseRearm = resolve;
      });

      const rearmHeld = new Promise<void>((resolve) => {
        rearmStarted = resolve;
      });

      const rearms: { requestId: string; status: number; text: string }[] = [];

      await page.route(REARM, async (route) => {
        // SAFETY: the page's own Retry body is the route's `{ requestId: UUID }`; the request id
        // is read, never trusted for anything but the assertion below.
        const body = JSON.parse(route.request().postData() ?? "{}") as { requestId: string };

        rearmStarted();
        await rearmGate;

        const response = await fetch(new URL(new URL(route.request().url()).pathname, base), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: route.request().postData() ?? undefined,
        });

        const text = await response.text();

        rearms.push({ requestId: body.requestId, status: response.status, text });

        await route.fulfill({
          status: response.status,
          headers: { "content-type": "application/json" },
          body: text,
        });
      });

      await open(page, issuePath(fixtures.none.code, fixtures.none.number), "#issue-comment");
      await page.locator(".issue-reply-delivery button").click();
      await rearmHeld;
      await expect(page.locator(".issue-reply-delivery button")).toHaveText("Retrying…");
      await expect(page.locator(".issue-reply-delivery button")).toBeDisabled();
      await captureState(page, "reply-retrying", ".issue-comment:last-child", { crop: "element" });

      const nonePath = `/projects/${fixtures.none.code}/issues/${fixtures.none.number}`;

      await page.route(`**/api${nonePath}`, async (route) => {
        const answer = issueThread(await request(nonePath));

        await route.fulfill({
          json: {
            ...answer,
            comments: answer.comments.map((entry) =>
              entry.id === fixtures.none.comment ? { ...entry, delivery: undefined } : entry,
            ),
          },
        });
      });
      releaseRearm();

      await until(() => rearms.length === 1, "the Retry POST's answer");

      await expect(page.locator(".issue-reply-delivery")).toHaveCount(0);

      const rearmed = rearms[0];

      if (rearmed === undefined) throw new Error("The Retry POST never reached the Worker");

      console.log(`REARM 200 requestId=${rearmed.requestId} status=${rearmed.status}`);
      expect(rearmed.status).toBe(200);
      expect(rearmed.requestId).toMatch(UUID);

      await page.unroute(REARM);
      await page.unroute(`**/api${nonePath}`);

      const raceLine = page.locator(".issue-comment:last-child .issue-reply-delivery");
      const retryButton = page.locator(".issue-comment:last-child .issue-reply-delivery button");
      let delivery = "missing";
      let releasePost!: () => void;
      let postStarted = false;
      let holdRead = false;
      let readHeld = false;
      let releaseRead!: () => void;

      const postGate = new Promise<void>((resolve) => {
        releasePost = resolve;
      });

      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });

      await page.route(gonePattern, async (route) => {
        const answer = issueThread(
          await request(`/projects/${fixtures.gone.code}/issues/${fixtures.gone.number}`),
        );

        if (holdRead) {
          readHeld = true;
          await readGate;
        }

        await route.fulfill({
          json: {
            ...answer,
            comments: answer.comments.map((entry) =>
              entry.id === fixtures.gone.comment ? { ...entry, delivery } : entry,
            ),
          },
        });
      });
      await page.route(REARM, async (route) => {
        postStarted = true;
        await postGate;
        await route.fulfill({
          json: { code: fixtures.gone.code, commentId: fixtures.gone.comment, delivery: "pending" },
        });
      });

      projectSocket = undefined;
      await open(page, issuePath(fixtures.gone.code, fixtures.gone.number), "#issue-comment");
      await expect(raceLine).toContainText(
        "Not delivered: the project's session no longer exists.",
      );
      await until(() => projectSocket !== undefined, "the routed project socket");
      await retryButton.click();
      await until(() => postStarted, "the held retry POST");
      await expect(retryButton).toHaveText("Retrying…");

      delivery = "paused";
      const failureLine = "Not delivered: the project is archived or the tracker is off.";

      const socket = currentProjectSocket();

      if (!socket) throw new Error("Project socket did not connect");

      socket.send(JSON.stringify({ type: "projects", version: 1, codes: [fixtures.gone.code] }));
      await expect(raceLine).toContainText(failureLine);
      await expect(retryButton).toHaveText("Retrying…");

      holdRead = true;
      releasePost();
      await until(() => readHeld, "the authoritative GET after the successful retry POST");
      await expect(raceLine).toContainText(failureLine);
      await expect(retryButton).toHaveText("Retrying…");
      await expect(retryButton).toBeDisabled();

      releaseRead();
      await expect(retryButton).toHaveText("Retry");
      await expect(raceLine).toContainText(failureLine);
      await page.unroute(REARM);
      await page.unroute(gonePattern);

      // 5. A 409: the reply was not in a failed state any more. No pending reply can be held still
      // in a running Worker, so this one answer is simulated; the refetch that follows is real.
      let threadReads = 0;

      await page.route(gonePattern, async (route) => {
        threadReads += 1;

        await route.fulfill({
          json: JSON.parse(
            await request(`/projects/${fixtures.gone.code}/issues/${fixtures.gone.number}`),
          ),
        });
      });
      await page.route(REARM, async (route) => {
        await route.fulfill({
          status: 409,
          json: { error: "Only a reply whose delivery gave up can be retried" },
        });
      });

      await open(page, issuePath(fixtures.gone.code, fixtures.gone.number), "#issue-comment");
      const readsBefore = threadReads;

      await page.locator(".issue-reply-delivery button").click();

      await until(() => threadReads > readsBefore, "the issue to be reread after the 409");
      await expect(page.locator(".issue-reply-delivery")).toContainText(
        "Not delivered: the project's session no longer exists.",
      );
      await expect(page.getByText("Could not retry. Try again.")).toHaveCount(0);

      console.log(`CONFLICT refetched reads=${threadReads - readsBefore}`);

      await page.unroute(REARM);
      await page.unroute(gonePattern);

      // 6. A failed retry: the issue's opening comment has no outbox row, so the real route 404s.
      // Two clicks of the same intent must replay one request id.
      const openingPattern = gonePattern;
      let failingDelivery: string | undefined = "gave-up";

      await page.route(openingPattern, async (route) => {
        // SAFETY: the Worker's own issue answer; this spec mutates only the fixture comment's
        // `delivery` before handing the same text back, and never reads another field.
        const answer = JSON.parse(
          await request(`/projects/${fixtures.gone.code}/issues/${fixtures.gone.number}`),
        ) as { comments: { id: number; delivery?: string }[] };

        for (const entry of answer.comments)
          if (entry.id === fixtures.goneOpening.comment) entry.delivery = failingDelivery;

        await route.fulfill({ json: answer });
      });

      const failures: { requestId: string; status: number }[] = [];

      await page.route(REARM, async (route) => {
        // SAFETY: the page's own Retry body is the route's `{ requestId: UUID }`; the request id
        // is read, never trusted for anything but the assertion below.
        const body = JSON.parse(route.request().postData() ?? "{}") as { requestId: string };

        const response = await fetch(new URL(new URL(route.request().url()).pathname, base), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: route.request().postData() ?? undefined,
        });

        failures.push({ requestId: body.requestId, status: response.status });

        await route.fulfill({
          status: response.status,
          headers: { "content-type": "application/json" },
          body: await response.text(),
        });
      });

      await open(page, issuePath(fixtures.gone.code, fixtures.gone.number), "#issue-comment");
      await assertDelivery(
        page,
        "Not delivered: the session could not be reached.",
        ".issue-comment:first-child",
      );
      await page.locator(".issue-comment:first-child .issue-reply-delivery button").click();
      await expect(page.getByText("Could not retry. Try again.")).toBeVisible();
      await expect(page.locator(".issue-comment:first-child .issue-reply-delivery")).toContainText(
        "Not delivered: the session could not be reached.",
      );
      await captureState(page, "reply-retry-failed", ".issue-comment:first-child", {
        crop: "element",
      });

      await page.locator(".issue-comment:first-child .issue-reply-delivery button").click();
      await until(() => failures.length === 2, "the second Retry POST to answer");

      console.log(
        `RETRY FAILED statuses=${failures.map((entry) => entry.status).join(",")} ` +
          `requestIds=${failures.map((entry) => entry.requestId).join(",")}`,
      );

      expect(failures.map((entry) => entry.status)).toEqual([404, 404]);
      expect(failures[0]?.requestId).toMatch(UUID);
      expect(failures[1]?.requestId).toBe(failures[0]?.requestId);

      failingDelivery = undefined;
      await page.unroute(REARM);
      await page.unroute(openingPattern);

      // 7. An epic has no session wake for its comments, so it shows no sentence and no line.
      await open(
        page,
        `/issues/${fixtures.epic.key}?project=${fixtures.epic.code}`,
        ".epic-detail",
      );
      await expect(page.locator(".epic-detail .issue-comment-box")).toBeVisible();
      await expect(page.locator(".epic-detail .issue-reply-notice")).toHaveCount(0);
      await expect(page.locator(".epic-detail .issue-reply-delivery")).toHaveCount(0);
      await captureState(page, "reply-epic", ".epic-detail .issue-comment-box", {
        crop: "element",
      });
    } finally {
      await page?.close().catch(() => {});
      connection?.close();
      await worker.stop();
    }
  },
);
