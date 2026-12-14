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

test("keeps a newer ordinary draft separate from a failed send", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} }, () => ({
    status: 502,
    error: "Request failed; check Worker logs",
  }));

  const { composer, prompt, send, pending } = await open(page, 390);

  await prompt.fill("Deploy it");
  await send.click();
  await expect(pending).toHaveCount(1);

  await prompt.fill("And then");
  fixture.gates[0].release();
  await expect(page.getByText("Request failed; check Worker logs")).toBeVisible();
  await expect(prompt).toHaveValue("And then");
  await expect(composer.getByRole("button", { name: "Retry failed message" })).toBeVisible();
  await expect(composer.locator(".composer-retry")).toContainText("Deploy it");
});

test("does not turn a failed Continue into a new task when /new was typed meanwhile", async ({
  page,
}) => {
  let attempts = 0;
  const error = "Request failed; check Worker logs";

  const fixture = await mock(page, { entries: [], docs: {} }, () =>
    ++attempts === 1 ? { status: 502, error } : undefined,
  );

  const { composer, prompt, send, pending } = await open(page, 360);
  const retry = composer.getByRole("button", { name: "Retry failed message" });
  const sendNew = composer.getByRole("button", { name: "Send new task" });
  const armed = composer.getByRole("button", { name: "New task armed, press to cancel" });
  const remove = composer.getByRole("button", { name: "Remove release-notes.txt" });

  await prompt.fill("Deploy it");
  await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
  await expect(remove).toBeVisible();
  await send.click();
  await expect(pending).toHaveCount(1);
  await expect.poll(() => fixture.sent.length).toBe(1);
  await prompt.fill("/new");
  fixture.gates[0].release();
  await expect(page.getByText(error)).toBeVisible();
  await expect(retry).toBeVisible();
  await expect(prompt).toHaveValue("/new");
  await expect(remove).toHaveCount(0);

  await prompt.press("Enter");
  await expect(armed).toBeVisible();
  expect(fixture.sent).toHaveLength(1);

  await retry.click();
  await expect.poll(() => fixture.sent.length).toBe(2);
  expect(fixture.sent[1]).toEqual(fixture.sent[0]);
  expect(fixture.sent[1]?.taskMode).toBeUndefined();
  fixture.gates[1].release();
  await expect(retry).toHaveCount(0);
  await expect(armed).toBeVisible();

  await prompt.fill("Start fresh");
  await sendNew.click();
  await expect.poll(() => fixture.sent.length).toBe(3);
  expect(fixture.sent[2]).toMatchObject({ content: "Start fresh", taskMode: "new" });
  expect(fixture.sent[2]?.files).toBeUndefined();
  fixture.gates[2].release();
});

test("keeps a partial /new command intact when a Continue with a file fails", async ({ page }) => {
  let attempts = 0;
  const error = "Request failed; check Worker logs";

  const fixture = await mock(page, { entries: [], docs: {} }, () =>
    ++attempts === 1 ? { status: 502, error } : undefined,
  );

  const { composer, prompt, send } = await open(page, 360);
  const remove = composer.getByRole("button", { name: "Remove release-notes.txt" });
  const retry = composer.getByRole("button", { name: "Retry failed message" });
  const option = composer.getByRole("option", { name: "/new Start a new task" });

  await prompt.fill("Continue release review");
  await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
  await expect(remove).toBeVisible();
  await send.click();
  await expect.poll(() => fixture.sent.length).toBe(1);
  await prompt.fill("/ne");
  await expect(option).toBeVisible();
  fixture.gates[0].release();
  await expect(retry).toBeVisible();
  await expect(prompt).toHaveValue("/ne");
  await expect(option).toBeVisible();
  await expect(remove).toHaveCount(0);

  await prompt.press("End");
  await prompt.press("w");
  await expect(composer.getByRole("button", { name: "Arm new task" })).toBeVisible();
  await retry.click();
  await expect.poll(() => fixture.sent.length).toBe(2);
  expect(fixture.sent[1]).toEqual(fixture.sent[0]);
  fixture.gates[1].release();
  await expect(retry).toHaveCount(0);
  await expect(prompt).toHaveValue("/new");
});

test("retries concurrent rejected Continue and inline /new sends separately", async ({ page }) => {
  const error = "Request failed; check Worker logs";
  let attempts = 0;

  const fixture = await mock(page, { entries: [], docs: {} }, () =>
    ++attempts <= 2 ? { status: 502, error } : undefined,
  );

  const { composer, prompt, send, pending } = await open(page, 360);
  const sendNew = composer.getByRole("button", { name: "Send new task" });
  const retry = composer.getByRole("button", { name: "Retry failed message" });
  const remove = composer.getByRole("button", { name: "Remove release-notes.txt" });

  await prompt.fill("Continue release review");
  await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
  await expect(remove).toBeVisible();
  await send.click();
  await expect.poll(() => fixture.sent.length).toBe(1);
  await prompt.fill("/new Review the queue");
  await sendNew.click();
  await expect(pending).toHaveCount(2);
  await expect(prompt).toHaveValue("");

  fixture.gates[0].release();
  await expect(retry).toBeVisible();
  await expect(retry).toBeDisabled();
  await expect.poll(() => fixture.sent.length).toBe(2);
  expect(fixture.sent[1]).toMatchObject({ content: "Review the queue", taskMode: "new" });
  expect(fixture.sent[1]?.files).toBeUndefined();

  fixture.gates[1].release();
  await expect(prompt).toHaveValue("/new Review the queue");
  await expect(remove).toHaveCount(0);
  await sendNew.click();
  await expect.poll(() => fixture.sent.length).toBe(3);
  expect(fixture.sent[2]).toEqual(fixture.sent[1]);
  fixture.gates[2].release();

  await retry.click();
  await expect.poll(() => fixture.sent.length).toBe(4);
  expect(fixture.sent[3]).toEqual(fixture.sent[0]);
  fixture.gates[3].release();
  await expect(retry).toHaveCount(0);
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

const armedName = "New task armed, press to cancel";
const sendNewName = "Send new task";

const releaseNotes = {
  name: "release-notes.txt",
  mimeType: "text/plain",
  buffer: Buffer.from("Example release checklist"),
};

test("sends the prompt and attachment without showing or posting /new", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { composer, prompt, send, pending } = await open(page, 1280);
  await expect(composer.getByRole("button", { name: "New task", exact: true })).toHaveCount(0);
  await prompt.fill("/new hello");
  await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
  await expect(composer.getByRole("button", { name: "Remove release-notes.txt" })).toBeVisible();
  await composer.getByRole("button", { name: sendNewName }).click();
  await expect.poll(() => fixture.sent.length).toBe(1);
  expect(fixture.sent[0]).toMatchObject({
    content: "hello",
    taskMode: "new",
    files: [{ name: releaseNotes.name, data: releaseNotes.buffer.toString("base64") }],
  });
  await expect(pending).toContainText("hello");
  await expect(pending).not.toContainText("/new");
  fixture.gates[0].release();
  await expect(send).toBeDisabled();
  fixture.push({ entries: [userEntry(1, fixture.sent[0].content)], docs: {} });
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("article", { name: "user message" })).toHaveText("hello");
});

test("bare /new keeps attachments, arms one send, and resets only after acceptance", async ({
  page,
}) => {
  let attempts = 0;
  const error = "Could not send this task.";

  const fixture = await mock(page, { entries: [], docs: {} }, () =>
    ++attempts === 1 ? { error } : undefined,
  );

  const { composer, prompt, send } = await open(page, 390);
  const chip = composer.getByRole("button", { name: armedName });
  const sendNew = composer.getByRole("button", { name: sendNewName });
  await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
  const remove = composer.getByRole("button", { name: "Remove release-notes.txt" });
  await expect(remove).toBeVisible();
  await prompt.fill("/new   ");
  await composer.getByRole("button", { name: "Arm new task" }).click();
  await expect(prompt).toHaveValue("");
  await expect(chip).toBeVisible();
  await expect(remove).toBeVisible();
  expect(fixture.sent).toHaveLength(0);

  await prompt.fill("Start fresh");
  await sendNew.click();
  await expect.poll(() => fixture.sent.length).toBe(1);
  expect(fixture.sent[0]).toMatchObject({ content: "Start fresh", taskMode: "new" });
  await expect(chip).toBeDisabled();
  fixture.gates[0].release();
  await expect(page.getByText(error)).toBeVisible();
  await expect(chip).toBeVisible();
  await expect(prompt).toHaveValue("Start fresh");
  await expect(remove).toBeVisible();

  await sendNew.click();
  await expect.poll(() => fixture.sent.length).toBe(2);
  expect(fixture.sent[1]).toEqual(fixture.sent[0]);
  fixture.gates[1].release();
  await expect(chip).toHaveCount(0);
  await prompt.fill("Continue this task");
  await send.click();
  await expect.poll(() => fixture.sent.length).toBe(3);
  expect(fixture.sent[2]?.taskMode).toBeUndefined();
  fixture.gates[2].release();
});

test("cancels an armed new task by click, Escape or Backspace", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { composer, prompt, send } = await open(page, 360);
  const chip = composer.getByRole("button", { name: armedName });

  for (const action of ["click", "Escape", "Backspace"]) {
    await prompt.fill("/new");
    await prompt.press("Enter");
    await expect(chip).toBeVisible();
    await expect(prompt).toHaveValue("");

    if (action === "click") await chip.locator("svg").click();
    else await prompt.press(action);
    await expect(chip).toHaveCount(0);
    await expect(prompt).toBeFocused();
    await expect(send).toBeDisabled();
  }

  expect(fixture.sent).toHaveLength(0);
});

test("Escape disarms a non-empty draft without counting toward stopping a run", async ({
  page,
}) => {
  await mock(page, { entries: [], docs: { "pi.live": { run: {} } } });
  const abort = Promise.withResolvers<void>();
  let stops = 0;
  await page.route("**/api/sessions/*/abort", async (route) => {
    stops++;
    await abort.promise;

    return route.fulfill({ json: {} });
  });

  const { composer, prompt, steer } = await open(page, 360);
  const stop = composer.getByRole("button", { name: "Stop agent" });
  const chip = composer.getByRole("button", { name: armedName });
  await expect(stop).toBeVisible();
  await prompt.fill("/new");
  await prompt.press("Enter");
  await expect(chip).toBeVisible();
  await prompt.fill("Leave my draft alone");
  await prompt.press("Escape");
  await expect(chip).toHaveCount(0);
  await expect(prompt).toHaveValue("Leave my draft alone");
  await expect(steer).toBeVisible();

  try {
    await prompt.press("Escape");
    await expect(stop).not.toBeDisabled();
    expect(stops).toBe(0);
    await prompt.press("Escape");
    await expect.poll(() => stops).toBe(1);
  } finally {
    abort.resolve();
  }
});

test("sends other spellings and leading whitespace literally as Continue", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { prompt, send } = await open(page, 1280);

  for (const [index, content] of ["/newfoo", " /new", "/New hello"].entries()) {
    await prompt.fill(content);
    await send.click();
    await expect.poll(() => fixture.sent.length).toBe(index + 1);
    expect(fixture.sent[index]?.content).toBe(content);
    expect(fixture.sent[index]?.taskMode).toBeUndefined();
    fixture.gates[index].release();
  }
});

test("keeps a busy /new draft and its attachment for a same-payload retry", async ({ page }) => {
  const reason = "Finish or stop the current run and clear queued messages to start a new task.";
  let attempts = 0;

  const fixture = await mock(page, { entries: [], docs: { "pi.live": { run: {} } } }, () =>
    ++attempts === 1 ? { status: 409, error: reason } : undefined,
  );

  const { composer, prompt, pending } = await open(page, 360);
  const draft = "/new\t  Separate task\nCheck the sample release notes.";
  const sendNew = composer.getByRole("button", { name: sendNewName });
  const remove = composer.getByRole("button", { name: "Remove release-notes.txt" });
  const stop = composer.getByRole("button", { name: "Stop agent" });

  await expect(stop).toBeVisible();
  await prompt.fill(draft);
  await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
  await expect(remove).toBeVisible();
  await sendNew.click();
  await expect(pending).toContainText("Separate task");
  await expect(pending).not.toContainText("/new");
  await expect.poll(() => fixture.sent.length).toBe(1);
  expect(fixture.sent[0]).toMatchObject({
    taskMode: "new",
    content: "Separate task\nCheck the sample release notes.",
    files: [{ name: releaseNotes.name, data: releaseNotes.buffer.toString("base64") }],
  });
  fixture.gates[0].release();
  await expect(page.getByText(reason)).toBeVisible();
  await expect(prompt).toHaveValue(draft);
  await expect(remove).toBeVisible();
  fixture.push({ entries: [], docs: {} });
  await expect(stop).toHaveCount(0);
  await sendNew.click();
  await expect.poll(() => fixture.sent.length).toBe(2);
  expect(fixture.sent[1]).toEqual(fixture.sent[0]);
  fixture.gates[1].release();
  await expect(composer.getByRole("button", { name: "Send message" })).toBeVisible();
});

for (const inline of [true, false]) {
  test(`keeps a rejected ${inline ? "inline" : "armed"} New task separate from a newer draft`, async ({
    page,
  }) => {
    const reason = "Finish or stop the current run and clear queued messages to start a new task.";
    let attempts = 0;

    const fixture = await mock(page, { entries: [], docs: {} }, () =>
      ++attempts === 1 ? { status: 409, error: reason } : undefined,
    );

    const { composer, prompt, send } = await open(page, 360);
    const chip = composer.getByRole("button", { name: armedName });
    const remove = composer.getByRole("button", { name: "Remove release-notes.txt" });
    const retry = composer.getByRole("button", { name: "Retry failed new task" });

    if (!inline) {
      await prompt.fill("/new");
      await prompt.press("Enter");
      await expect(chip).toBeVisible();
    }

    const draft = inline ? "/new First draft" : "First draft";
    await prompt.fill(draft);
    await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
    await expect(remove).toBeVisible();
    await composer.getByRole("button", { name: sendNewName }).click();
    await expect.poll(() => fixture.sent.length).toBe(1);
    expect(fixture.sent[0]).toMatchObject({ content: "First draft", taskMode: "new" });
    await prompt.fill("Next message");
    fixture.gates[0].release();
    await expect(page.getByText(reason)).toBeVisible();
    await expect(retry).toBeVisible();
    await expect(composer.locator(".composer-retry")).toContainText(draft);
    await expect(prompt).toHaveValue("Next message");
    await expect(chip).toHaveCount(0);
    await expect(remove).toHaveCount(0);

    await retry.click();
    await expect.poll(() => fixture.sent.length).toBe(2);
    expect(fixture.sent[1]).toEqual(fixture.sent[0]);
    await expect(send).toBeDisabled();
    fixture.gates[1].release();
    await expect(retry).toHaveCount(0);
    await expect(prompt).toHaveValue("Next message");
    await prompt.press("Enter");
    await expect.poll(() => fixture.sent.length).toBe(3);
    expect(fixture.sent[2]?.content).toBe("Next message");
    expect(fixture.sent[2]?.taskMode).toBeUndefined();
    expect(fixture.sent[2]?.files).toBeUndefined();
    fixture.gates[2].release();
  });
}

test("offers /new via a keyboard-selectable or tappable suggestion", async ({ page }) => {
  const fixture = await mock(page, { entries: [], docs: {} });
  const { composer, prompt } = await open(page, 390);
  const list = composer.getByRole("listbox", { name: "Slash commands" });
  const option = list.getByRole("option", { name: "/new Start a new task" });

  await prompt.fill("/");
  await expect(option).toBeVisible();
  await expect(composer.getByRole("status")).toContainText("Press Up or Down, then Enter");
  await prompt.press("ArrowDown");
  await expect(option).toHaveAttribute("aria-selected", "true");
  await expect(prompt).toHaveAttribute(
    "aria-activedescendant",
    await option.evaluate((element) => element.id),
  );
  await prompt.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(prompt).toHaveValue("/");
  await expect(composer.getByRole("status")).toHaveText("");

  await prompt.fill("/n");
  await prompt.press("ArrowUp");
  await prompt.press("Enter");
  await expect(prompt).toHaveValue("/new ");
  await expect(prompt).toBeFocused();
  await expect(list).toHaveCount(0);
  await expect(composer.getByRole("button", { name: "Arm new task" })).not.toBeDisabled();

  await prompt.fill("/");
  await option.click();
  await expect(prompt).toHaveValue("/new ");
  await expect(prompt).toBeFocused();
  expect(fixture.sent).toHaveLength(0);
});

for (const width of [1280, 440, 390, 360]) {
  test(`fits crowded composer controls at ${width}px without clipping`, async ({ page }) => {
    const fixture = await mock(page, { entries: [], docs: {} });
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
    const { prompt, composer } = await open(page, width);
    const toolbar = composer.locator(".composer-toolbar");

    const model = composer.getByRole("button", {
      name: /Model: GPT-6.3 Astra, effort: Extra high, fast\. Workers:/,
    });

    const draft = "Separate task\nCheck the sample release notes.";

    await prompt.fill(draft);
    await composer.locator('input[type="file"]').setInputFiles(releaseNotes);
    await expect(composer.getByRole("button", { name: "Remove release-notes.txt" })).toBeVisible();
    await expect(composer.getByRole("button", { name: "Send later (1 scheduled)" })).toBeVisible();
    await expect(model).toBeVisible();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });

    async function checkToolbar(count: number) {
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

      const buttons = await toolbar.evaluate((element) => {
        const row = element.getBoundingClientRect();

        return Array.from(element.querySelectorAll("button"), (button) => {
          const box = button.getBoundingClientRect();

          return {
            width: box.width,
            height: box.height,
            center: box.top + box.height / 2,
            within: box.left >= row.left && box.right <= row.right,
          };
        });
      });

      expect(buttons).toHaveLength(count);
      expect(buttons.every(({ center, within }) => within && center === buttons[0]?.center)).toBe(
        true,
      );

      if (width < 500)
        expect(buttons.every(({ width, height }) => width >= 44 && height >= 44)).toBe(true);
    }

    async function checkTouchTarget(target: ReturnType<Page["locator"]>) {
      const fits = await target.evaluate((element) => {
        const box = element.getBoundingClientRect();

        return box.width >= 44 && box.height >= 44;
      });

      expect(fits).toBe(true);
    }

    await checkToolbar(4);
    await prompt.fill("/");
    const option = composer.getByRole("option", { name: "/new Start a new task" });
    await expect(option).toBeVisible();
    await checkToolbar(4);

    if (width < 500) await checkTouchTarget(option);
    await prompt.fill("/new");
    await prompt.press("Enter");
    const chip = composer.getByRole("button", { name: armedName });
    await expect(chip).toBeVisible();
    await expect(toolbar.getByRole("button", { name: armedName })).toHaveCount(0);

    if (width < 500) await checkTouchTarget(chip);
    await prompt.fill(draft);
    await checkToolbar(4);
    await chip.click();
    fixture.push({ entries: [], docs: { "pi.live": { run: {} } } });
    await expect(composer.getByRole("button", { name: "Stop agent" })).toBeVisible();
    await checkToolbar(5);
  });
}
