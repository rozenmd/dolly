import { Buffer } from "node:buffer";
import { expect, test, type Page } from "./browser";
import { readSessionCache, Snapshot } from "../src/lib/api";

const app = {
  connected: true,
  owner: "octocat",
  appSlug: "dolly-test",
  installUrl: "https://github.com/apps/dolly-test/installations/new",
  settingsUrl: "https://github.com/settings/apps/dolly-test",
  ingress: "https://dolly-ingress.example.workers.dev/hooks/github",
  senders: ["octocat"],
};

const signedIn = { github: app, ownerClaimed: true, user: { login: "octocat" } };

const session = {
  id: "sending",
  model: "gpt-6-sol",
  title: "Send latency",
  repository: "",
  updatedAt: 1,
};

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

const hash = "a".repeat(64);

type Prompt = {
  taskMode?: "new";
  content: string;
  requestId: string;
  images?: { mimeType: string; data: string; name?: string }[];
  files?: { name: string; data: string }[];
};

type View = typeof Snapshot.Type;

type Entry = View["entries"][number];

type Blocks = Extract<NonNullable<Entry["model"]>[number]["content"], readonly unknown[]>;

type Block = Blocks[number];

const userEntry = (id: number, content: string, images: readonly Block[] = []): Entry => ({
  id,
  kind: "pi.user",
  model: [
    {
      role: "user",
      content: images.length
        ? [{ type: "text", text: content } satisfies Block, ...images]
        : content,
    },
  ],
});

const assistantEntry = (id: number, content: string): Entry => ({
  id,
  kind: "pi.assistant",
  model: [{ role: "assistant", content, stopReason: "stop" }],
});

type Fixture = {
  sent: Prompt[];

  gates: { release: () => void }[];

  push: (snapshot: View) => void;
};

async function mock(
  page: Page,
  initial: View,
  answer?: (prompt: Prompt) => { status?: number; error?: string } | undefined,
): Promise<Fixture> {
  const sent: Prompt[] = [];
  const gates: { release: () => void }[] = [];
  const sockets: { send: (message: string) => void }[] = [];
  let snapshot = initial;

  await page.routeWebSocket("**/api/sessions/*/events", (socket) => {
    sockets.push(socket);
    socket.send(JSON.stringify(snapshot));
  });

  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/auth/anthropic") return route.fulfill({ json: { connected: false } });

    if (path === "/api/integrations/github/repositories")
      return route.fulfill({ json: { repositories: [] } });

    if (path === "/api/sessions") return route.fulfill({ json: [session] });

    if (path === `/api/sessions/${session.id}`) return route.fulfill({ json: snapshot });

    if (path.startsWith("/api/screenshots/png/"))
      return route.fulfill({ body: Buffer.from(png, "base64"), contentType: "image/png" });

    if (path === `/api/sessions/${session.id}/messages`) {
      // SAFETY: the composer posts a prompt body in the shape `Prompt` describes.
      const prompt = route.request().postDataJSON() as Prompt;
      sent.push(prompt);

      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));

      gates.push({ release });
      await held;

      const response = answer?.(prompt);

      return response?.error
        ? route.fulfill({ status: response.status ?? 502, json: { error: response.error } })
        : route.fulfill({
            status: response?.status ?? 202,
            json: { submissionId: sent.length, promptedAt: Date.now() },
          });
    }

    return route.fulfill({ json: {} });
  });

  return {
    sent,
    gates,
    push: (next) => {
      snapshot = next;

      for (const socket of sockets) socket.send(JSON.stringify(next));
    },
  };
}

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
  await page.goto(`/session/${session.id}`);

  const composer = page.locator("form.composer");
  const prompt = page.getByRole("textbox", { name: "Message your agent" });
  await expect(prompt).toBeVisible();

  return {
    composer,
    prompt,
    send: composer.getByRole("button", { name: "Send message" }),
    steer: composer.getByRole("button", { name: "Steer into the running turn" }),
    pending: page.locator("[data-sending]"),
  };
}

for (const width of [1280, 390]) {
  test(`clears the composer and shows the message while a send is in flight at ${width}px`, async ({
    page,
  }) => {
    const fixture = await mock(page, { entries: [], docs: {} });
    const { composer, prompt, send, pending } = await open(page, width);

    await prompt.fill("Ship the fix");
    await send.click();

    await expect(prompt).toHaveValue("");
    await expect(prompt).not.toBeDisabled();
    await expect(composer.getByRole("button", { name: "Send message" })).toBeDisabled();
    await expect(pending).toHaveCount(1);
    await expect(pending).toContainText("Ship the fix");
    await expect(pending.getByRole("status")).toHaveText("Sending…");
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.gates).toHaveLength(1);
    expect(fixture.sent[0]).toMatchObject({ content: "Ship the fix" });

    fixture.gates[0].release();
    await expect(pending.getByRole("status")).toHaveCount(0);
    await expect(pending).toHaveCount(1);

    fixture.push({ entries: [userEntry(1, "Ship the fix")], docs: {} });
    await expect(pending).toHaveCount(0);
    await expect(page.getByRole("article", { name: "user message" })).toHaveCount(1);
    await expect(page.getByRole("article", { name: "user message" })).toContainText("Ship the fix");
    await expect(prompt).not.toBeDisabled();
  });
}

test("keeps an already-running turn's reply while the steer is pending", async ({ page }) => {
  const fixture = await mock(page, {
    entries: [userEntry(1, "Start"), assistantEntry(2, "Working on it")],
    docs: { "pi.live": { run: {} } },
  });

  const { composer, prompt, steer, pending } = await open(page, 1280);

  await prompt.fill("Use the other repo");
  await steer.click();

  await expect(pending).toHaveCount(1);
  await expect(pending).toContainText("Use the other repo");
  await expect(page.getByRole("article", { name: "assistant message" })).toContainText(
    "Working on it",
  );

  await expect(prompt).not.toBeDisabled();
  await expect(composer.getByRole("button", { name: "Steer into the running turn" })).toHaveCount(
    0,
  );

  fixture.gates[0].release();
  fixture.push({
    entries: [userEntry(1, "Start"), assistantEntry(2, "Working on it")],
    docs: {
      "pi.live": { run: {} },
      "pi.inbox": { items: [{ id: 1, mode: "steer", content: "Use the other repo" }] },
    },
  });
  await expect(page.getByRole("article", { name: "steering message" })).toHaveCount(1);
  await expect(pending).toHaveCount(0);

  fixture.push({
    entries: [
      userEntry(1, "Start"),
      assistantEntry(2, "Working on it"),
      userEntry(3, "Use the other repo"),
    ],
    docs: { "pi.live": { run: {} } },
  });
  await expect(page.getByRole("article", { name: "steering message" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "user message" })).toHaveCount(2);
  await expect(page.getByRole("article", { name: "user message" }).last()).toContainText(
    "Use the other repo",
  );
});

test("puts a failed send back in the composer with its error", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} }, () => ({
    status: 502,
    error: "Request failed; check Worker logs",
  }));

  const { prompt, send, pending } = await open(page, 1280);

  await prompt.fill("Deploy it");
  await send.click();
  await expect(pending).toHaveCount(1);

  fixture.gates[0].release();
  await expect(page.getByText("Request failed; check Worker logs")).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(prompt).toHaveValue("Deploy it");
  await expect(prompt).toBeFocused();
  await expect(prompt).not.toBeDisabled();
});

test("keeps what the owner typed while a failed send goes back below it", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} }, () => ({
    status: 502,
    error: "Request failed; check Worker logs",
  }));

  const { prompt, send, pending } = await open(page, 390);

  await prompt.fill("Deploy it");
  await send.click();
  await expect(pending).toHaveCount(1);

  await prompt.fill("And then");
  fixture.gates[0].release();
  await expect(page.getByText("Request failed; check Worker logs")).toBeVisible();
  await expect(prompt).toHaveValue("And then\n\nDeploy it");
});

test("keeps the order of a second send while the first is pending", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { prompt, send, pending } = await open(page, 390);

  await prompt.fill("one");
  await send.click();
  await expect(pending).toHaveCount(1);

  await prompt.fill("two");
  await send.click();
  await expect(pending).toHaveCount(2);
  await expect(pending.nth(0)).toContainText("one");
  await expect(pending.nth(1)).toContainText("two");

  expect(fixture.sent.map((prompt) => prompt.content)).toEqual(["one"]);
  fixture.gates[0].release();
  await expect.poll(() => fixture.sent.map((prompt) => prompt.content)).toEqual(["one", "two"]);
  fixture.gates[1].release();

  fixture.push({ entries: [userEntry(1, "one"), userEntry(2, "two")], docs: {} });
  await expect(pending).toHaveCount(0);
  const messages = page.getByRole("article", { name: "user message" });
  await expect(messages).toHaveCount(2);
  await expect(messages.nth(0)).toContainText("one");
  await expect(messages.nth(1)).toContainText("two");
});

test("shows an attached image with the pending message and only once it lands", async ({
  page,
}) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { composer, prompt, send, pending } = await open(page, 390);

  await composer.locator('input[type="file"]').setInputFiles({
    name: "shot.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });
  await expect(composer.getByRole("img", { name: "shot.png" })).toBeVisible();
  await prompt.fill("Look at this");
  await send.click();

  await expect(pending).toHaveCount(1);
  await expect(pending.getByRole("img", { name: "shot.png" })).toBeVisible();
  expect(fixture.sent[0]).toMatchObject({
    content: "Look at this",
    images: [{ mimeType: "image/png", data: png, name: "shot.png" }],
  });

  await expect(composer.getByRole("img")).toHaveCount(0);

  fixture.gates[0].release();
  fixture.push({
    entries: [
      userEntry(1, "Look at this", [
        { type: "image", data: `r2://screenshots/png/${hash}`, name: "shot.png" },
      ]),
    ],
    docs: {},
  });
  await expect(pending).toHaveCount(0);
  const message = page.getByRole("article", { name: "user message" });
  await expect(message).toHaveCount(1);
  await expect(message.getByRole("img", { name: "shot.png" })).toBeVisible();
});

test("a queued steer with the same words never passes for a failed send", async ({ page }) => {
  const fixture = await mock(
    page,
    {
      entries: [userEntry(1, "Start")],
      docs: {
        "pi.live": { run: {} },
        "pi.inbox": { items: [{ id: 9, mode: "steer", content: "Continue" }] },
      },
    },
    () => ({ status: 502, error: "Request failed; check Worker logs" }),
  );

  const { prompt, steer, pending } = await open(page, 1280);

  await prompt.fill("Continue");
  await steer.click();
  await expect(pending).toHaveCount(1);

  fixture.gates[0].release();
  await expect(page.getByText("Request failed; check Worker logs")).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(prompt).toHaveValue("Continue");
  await expect(page.getByRole("article", { name: "steering message" })).toContainText("Continue");
});

test("leaves the second send pending when only the first entry has arrived", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { prompt, send, pending } = await open(page, 390);

  await prompt.fill("one");
  await send.click();
  await expect(pending).toHaveCount(1);

  await prompt.fill("two");
  await send.click();
  await expect(pending).toHaveCount(2);

  fixture.gates[0].release();
  await expect.poll(() => fixture.sent.map((item) => item.content)).toEqual(["one", "two"]);
  fixture.push({ entries: [userEntry(1, "one")], docs: {} });

  await expect(pending).toHaveCount(1);
  await expect(pending).toContainText("two");

  fixture.gates[1].release();
  fixture.push({ entries: [userEntry(1, "one"), userEntry(2, "two")], docs: {} });
  await expect(pending).toHaveCount(0);
  const messages = page.getByRole("article", { name: "user message" });
  await expect(messages).toHaveCount(2);
  await expect(messages.nth(1)).toContainText("two");
});

test("sends the same words twice under their own request IDs", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { prompt, send, pending } = await open(page, 1280);

  await prompt.fill("Continue");
  await send.click();
  await prompt.fill("Continue");
  await send.click();
  await expect(pending).toHaveCount(2);

  fixture.gates[0].release();
  await expect.poll(() => fixture.sent.length).toBe(2);
  fixture.gates[1].release();

  const [first, second] = fixture.sent;

  expect(first?.requestId).not.toBe(second?.requestId);

  fixture.push({ entries: [userEntry(1, "Continue"), userEntry(2, "Continue")], docs: {} });
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("article", { name: "user message" })).toHaveCount(2);
});

test("does not let the first of two identical entries settle the second send", async ({ page }) => {
  let posts = 0;

  const fixture = await mock(page, { entries: [], docs: {} }, () => {
    posts += 1;

    return posts === 2 ? { status: 502, error: "Request failed; check Worker logs" } : undefined;
  });

  const { prompt, send, pending } = await open(page, 390);

  await prompt.fill("Continue");
  await send.click();
  await prompt.fill("Continue");
  await send.click();
  await expect(pending).toHaveCount(2);

  fixture.gates[0].release();
  await expect.poll(() => fixture.sent.length).toBe(2);
  fixture.push({ entries: [userEntry(1, "Continue")], docs: {} });

  await expect(pending).toHaveCount(1);
  await expect(page.getByRole("article", { name: "user message" })).toHaveCount(1);

  fixture.gates[1].release();
  await expect(page.getByText("Request failed; check Worker logs")).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(prompt).toHaveValue("Continue");
  await expect(page.getByRole("article", { name: "user message" })).toHaveCount(1);
});

test("an acknowledged send keeps its sidebar row on remount without certifying its local edit", async ({
  page,
}) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const offered: (string | undefined)[] = [];
  const release = Promise.withResolvers<void>();
  await page.route("**/api/sessions?scope=active", async (route) => {
    offered.push(route.request().headers()["if-none-match"]);

    if (offered.length > 1) await release.promise;

    return route.fulfill({ json: [session], headers: { ETag: '"40:active"' } });
  });
  const { prompt, send } = await open(page, 1280);

  const cached = async () =>
    readSessionCache(
      await page.evaluate(() => localStorage.getItem("dolly.sessions.cache.v2") ?? ""),
    );

  expect((await cached())?.proof?.version).toBe(40);
  await prompt.fill("Check the build");
  await send.click();
  await expect.poll(() => fixture.gates.length).toBe(1);
  fixture.gates[0].release();
  await expect.poll(async () => Boolean((await cached())?.rows[0]?.promptedAt)).toBe(true);
  const edited = await cached();
  expect(edited?.proof?.version).toBeUndefined();

  try {
    await page.reload();
    await expect.poll(() => offered.length).toBe(2);
    expect(await cached()).toEqual(edited);
    expect(offered).toEqual([undefined, undefined]);
  } finally {
    release.resolve();
  }

  await expect.poll(async () => (await cached())?.proof?.version).toBe(40);
});

test("shows the full desktop model label when there is room", async ({ page }) => {
  await mock(page, { entries: [], docs: {} });
  await page.route("**/api/sessions?scope=active", (route) =>
    route.fulfill({ json: [{ ...session, model: "gpt-6.3-astra", thinkingLevel: "medium" }] }),
  );

  const { composer } = await open(page, 1440);

  const model = composer.getByRole("button", { name: "Model: GPT-6.3 Astra, effort: Medium" });
  const label = model.locator(".model-control-model");
  await expect(label).toHaveText("GPT-6.3 Astra");
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

for (const width of [1280, 440, 390, 360]) {
  test(`keeps New task after a 409 and returns to Continue after one accepted send at ${width}px`, async ({
    page,
  }) => {
    let attempts = 0;
    const reason = "Finish or stop the current run and clear queued messages to start a new task.";

    const fixture = await mock(page, { entries: [], docs: {} }, () =>
      ++attempts === 1 ? { status: 409, error: reason } : undefined,
    );

    await page.route("**/api/sessions?scope=active", (route) =>
      route.fulfill({
        json: [
          {
            ...session,
            model: "gpt-6.3-astra",
            thinkingLevel: "xhigh",
            speed: "fast",
            orchestrator: true,
            workerModel: "gpt-6.2-sol",
          },
        ],
      }),
    );
    await page.route("**/api/sessions/*/scheduled", (route) =>
      route.fulfill({
        json: {
          scheduled: [
            {
              id: "1",
              at: new Date(Date.now() + 60_000).toISOString(),
              prompt: "Check CI",
              source: "owner",
            },
          ],
        },
      }),
    );

    const { prompt, composer, send, pending } = await open(page, width);

    const mode = composer.getByRole("button", { name: "New task", exact: true });
    const newTask = composer.getByRole("button", { name: "Send new task", exact: true });
    const draft = "Separate task\nCheck the sample release notes.";
    await prompt.fill(draft);
    await expect(
      composer.getByRole("button", { name: "Send later (1 scheduled)", exact: true }),
    ).toBeVisible();

    const model = composer.getByRole("button", {
      name: /Model: GPT-6.3 Astra, effort: Extra high, fast\. Workers:/,
    });

    await expect(model).toBeVisible();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });

    async function checkLabels() {
      for (const selector of [
        ".model-control-model",
        ".model-control-effort",
        ".model-control-workers",
      ]) {
        const label = model.locator(selector);

        const overflow = await label.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        );

        expect({ selector, fits: overflow <= 0 }).toEqual({ selector, fits: true });
      }
    }

    await checkLabels();
    await expect(mode).toHaveAttribute("aria-pressed", "false");
    await expect(mode).toHaveAttribute("aria-description", "Current mode: Continue.");
    await mode.press("Space");
    await expect(mode).toHaveAttribute("aria-pressed", "true");
    await expect(
      mode.locator(width <= 410 ? ".composer-task-mode-short" : ".composer-task-mode-full"),
    ).toBeVisible();
    await checkLabels();
    await expect(mode).toBeFocused();
    await expect(mode).toHaveCSS("outline-style", "solid");
    await mode.press("Enter");
    await expect(mode).toHaveAttribute("aria-pressed", "false");
    expect(fixture.sent).toHaveLength(0);

    async function checkToolbar() {
      const boxes = await composer.locator(".composer-toolbar").evaluate((element) => {
        const row = element.getBoundingClientRect();

        return Array.from(element.querySelectorAll("button")).map((button) => {
          const box = button.getBoundingClientRect();

          return {
            width: box.width,
            height: box.height,
            top: box.top,
            within: box.left >= row.left && box.right <= row.right,
          };
        });
      });

      expect(boxes).toHaveLength(5);
      expect(
        boxes.every(
          (box) => box.within && box.top === boxes[0]?.top && box.width >= 44 && box.height >= 44,
        ),
      ).toBe(true);
    }

    if (width < 500) await checkToolbar();
    await mode.click();
    await mode.locator("svg").click();
    await expect(mode).toHaveAttribute("aria-pressed", "false");
    await mode.click();
    await expect(mode).toHaveAttribute("aria-pressed", "true");

    if (width < 500) {
      await checkToolbar();
      await expect(composer.locator(".model-control-fast")).toBeVisible();
      await expect(composer.locator(".model-control-workers-icon")).toBeVisible();
    }

    if (width === 360) {
      await composer.locator('input[type="file"]').setInputFiles({
        name: "release-notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Example release checklist"),
      });
      await expect(
        composer.getByRole("button", { name: "Remove release-notes.txt" }),
      ).toBeVisible();
      await checkToolbar();
      await checkLabels();
      fixture.push({ entries: [], docs: { "pi.live": { run: {} } } });

      const stop = composer.getByRole("button", { name: "Stop agent" });
      await expect(stop).toBeVisible();
      await checkLabels();
      const stopTop = await stop.evaluate((element) => element.getBoundingClientRect().top);

      expect(await newTask.evaluate((element) => element.getBoundingClientRect().top)).toBe(
        stopTop,
      );
      expect(await mode.evaluate((element) => element.getBoundingClientRect().top)).toBe(stopTop);
      expect(
        await model.evaluate((element) => element.getBoundingClientRect().bottom),
      ).toBeLessThanOrEqual(stopTop);
    }

    await newTask.click();
    await expect(pending).toHaveCount(1);
    await expect.poll(() => fixture.sent.length).toBe(1);
    await expect(mode).toBeDisabled();
    fixture.gates[0].release();
    await expect(page.getByText(reason)).toBeVisible();
    await expect(prompt).toHaveValue(draft);
    await expect(mode).toHaveAttribute("aria-pressed", "true");

    if (width === 360) {
      fixture.push({ entries: [], docs: {} });
      await expect(composer.getByRole("button", { name: "Stop agent" })).toHaveCount(0);
      await expect(
        composer.getByRole("button", { name: "Remove release-notes.txt" }),
      ).toBeVisible();
    }

    await newTask.click();
    await expect.poll(() => fixture.sent.length).toBe(2);
    expect(fixture.sent[1]).toEqual(fixture.sent[0]);
    expect(fixture.sent[1]?.taskMode).toBe("new");
    fixture.gates[1].release();
    await expect(mode).toHaveAttribute("aria-pressed", "false");
    await prompt.fill("Continue this task");
    await send.click();
    await expect.poll(() => fixture.sent.length).toBe(3);
    expect(fixture.sent[2]?.taskMode).toBeUndefined();
    fixture.gates[2].release();
  });
}
