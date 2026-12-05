import { Buffer } from "node:buffer";
import { expect, test, type Page } from "./browser";
import { readSessionCache, Snapshot } from "../src/lib/api";

/**
 * A send is optimistic: the composer clears and the message shows in the conversation as pending
 * the moment the owner submits, and the server's own entry replaces it when it arrives. These
 * fixtures hold the prompt request open so the tests see that state, which a real send rarely
 * lasts long enough to observe.
 */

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
  /** Prompt bodies as they arrived, in order. */
  sent: Prompt[];
  /** One entry per held prompt request: `release` lets the route answer it. */
  gates: { release: () => void }[];
  /** A live snapshot pushed to every open session socket. */
  push: (snapshot: View) => void;
};

/** Route the workspace's API; the prompt route waits for the test to release it. */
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
  await page.goto(`/session/${session.id}`, { waitUntil: "networkidle" });

  const composer = page.locator("form.composer");
  await expect(composer).toBeVisible();

  return {
    composer,
    prompt: page.getByRole("textbox", { name: "Message your agent" }),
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

    // Before the server has answered: the composer is the owner's again, and the message shows.
    await expect(prompt).toHaveValue("");
    await expect(prompt).not.toBeDisabled();
    await expect(composer.getByRole("button", { name: "Send message" })).toBeDisabled();
    await expect(pending).toHaveCount(1);
    await expect(pending).toContainText("Ship the fix");
    await expect(pending.getByRole("status")).toHaveText("Sending…");
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.gates).toHaveLength(1);
    expect(fixture.sent[0]).toMatchObject({ content: "Ship the fix" });

    // Acknowledged, still not in the transcript: pending, without the sending label.
    fixture.gates[0].release();
    await expect(pending.getByRole("status")).toHaveCount(0);
    await expect(pending).toHaveCount(1);

    // The server's entry replaces the pending one: one message, never two.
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
  // The turn is still running; the composer stays usable.
  await expect(prompt).not.toBeDisabled();
  await expect(composer.getByRole("button", { name: "Steer into the running turn" })).toHaveCount(
    0,
  );

  // Queued as a steer before the boundary places it: the steer's own bubble, not a second copy.
  // The submission the 202 admitted (sent.length at the time) is the queue item's id.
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

  // The boundary places it: the transcript's own message, once, and the steer bubble is gone.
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

  // The owner starts the next message while the first is still out; it is never replaced.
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

  // The second request goes out only after the first, so the session takes them in order.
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
  // The attachment tray is empty at once, like the draft.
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
  // The running turn already holds a "Continue"; this send says the same and fails. Matching the
  // queue by text would call it delivered and lose the draft.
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

  // The first lands and the second request goes out, still unanswered.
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
  // "Continue" sent twice: the first lands, the second's POST then fails before committing. The
  // first entry must not pass for the second (which left the pending list when it was shown).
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

  // One entry, and the second send is still not it.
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
