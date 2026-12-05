import { readSessionCache } from "../src/lib/api";
import { expect, test, type Page } from "./browser";

const auth = {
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

function session(id: string, title: string, archived = false) {
  return { id, title, archived, model: "gpt-6-sol", repository: "", updatedAt: 1 };
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: auth });

    if (path === "/api/auth/anthropic") return route.fulfill({ json: { connected: false } });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/settings/chief") return route.fulfill({ json: { name: "Chief of staff" } });

    if (path === "/api/integrations/github/repositories")
      return route.fulfill({ json: { repositories: [] } });

    return route.fulfill({ status: 404, json: { error: "Not configured" } });
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) => {
    const id = new URL(socket.url()).pathname.split("/").at(-2);
    socket.send(
      JSON.stringify({
        entries: [
          { id: 1, kind: "pi.user", model: [{ role: "user", content: `Prompt for ${id}` }] },
        ],
        docs: {},
      }),
    );
  });
});

test("ignores retired browser archive data and uses the server list", async ({ page }) => {
  const legacy = [session("task", "Old browser title", true)];
  let imports = 0;

  await page.addInitScript((sessions) => {
    const key = "dolly.sessions.v1";
    localStorage.setItem(key, JSON.stringify(sessions));
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (name) {
      if (name === key) document.documentElement.dataset.legacySessionRead = "true";

      return getItem.call(this, name);
    };
  }, legacy);
  await page.route("**/api/sessions/import", (route) => {
    imports++;

    return route.fulfill({ status: 404 });
  });
  await page.route("**/api/sessions*", (route) =>
    route.fulfill({ json: [session("task", "Server task")] }),
  );

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Server task", exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.dataset.legacySessionRead),
  ).toBeUndefined();
  expect(imports).toBe(0);
});

test("loads server sessions while provider discovery waits and coalesces focus refreshes", async ({
  page,
}) => {
  const startup = Promise.withResolvers<void>();
  const polling = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<void>();
  let lists = 0;
  await page.addInitScript(() => {
    // Count at fetch dispatch, before a request reaches the fixture.
    const original = window.fetch;
    window.fetch = (input, init) => {
      if (String(input).startsWith("/api/sessions?scope=")) {
        const root = document.documentElement;
        root.dataset.sessionFetches = String(Number(root.dataset.sessionFetches ?? 0) + 1);
      }

      return original(input, init);
    };
  });
  await page.route("**/api/auth/chatgpt", async (route) => {
    await provider.promise;

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.route("**/api/sessions*", async (route) => {
    const call = ++lists;

    if (call === 1) await startup.promise;

    if (call === 2) await polling.promise;

    return route.fulfill({ json: [session("task", `Server task ${call}`)] });
  });

  const focus = () =>
    page.evaluate(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();

      return Number(document.documentElement.dataset.sessionFetches);
    });

  try {
    await page.goto("/");
    await expect.poll(() => lists).toBe(1);
    expect(await focus()).toBe(1);
    startup.resolve();
    await expect(page.getByRole("heading", { name: "Server task 1", exact: true })).toBeVisible();

    expect(await focus()).toBe(2);
    await expect.poll(() => lists).toBe(2);
    expect(await focus()).toBe(2);
    polling.resolve();
    await expect(page.getByRole("heading", { name: "Server task 2", exact: true })).toBeVisible();

    expect(await focus()).toBe(3);
    await expect(page.getByRole("heading", { name: "Server task 3", exact: true })).toBeVisible();
  } finally {
    startup.resolve();
    polling.resolve();
    provider.resolve();
  }
});

const older = session("older", "Remembered task");
const newest = { ...session("newest", "Latest task"), updatedAt: 2 };
const fresh = [newest, older];
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const retry = (page: Page) => page.getByRole("button", { name: "Retry now", exact: true });

// Hold the successful response until assertions against the pending or failed UI are complete.
async function holdList(page: Page, rows: typeof fresh, firstFailure?: number) {
  const gate = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  let calls = 0;
  await page.route("**/api/sessions*", async (route) => {
    if (++calls === 1 && firstFailure)
      return route.fulfill({ status: firstFailure, json: { error: "List unavailable" } });
    await gate.promise;
    await route.fulfill({ json: rows });
    delivered.resolve();
  });

  return { release: gate.resolve, delivered: delivered.promise, calls: () => calls };
}

async function remember(page: Page, cache: typeof fresh, sessionId = older.id) {
  await page.addInitScript(
    ({ rows, sessionId }) => {
      localStorage.setItem("dolly.sessions.open.v1", JSON.stringify({ sessionId }));

      if (rows.length) localStorage.setItem("dolly.sessions.cache.v1", JSON.stringify(rows));
    },
    { rows: cache, sessionId },
  );
}

// Record even a placeholder that vanishes before the next CDP assertion.
function recordEmptyStates() {
  new MutationObserver(() => {
    const early = document.querySelector(
      ".sidebar-empty, .empty-state, .get-started, [role=dialog]",
    );

    if (early) document.documentElement.dataset.prematureState = early.outerHTML.slice(0, 200);
  }).observe(document, { childList: true, subtree: true });
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
]) {
  test.describe(`session list at ${width}×${height}`, () => {
    test.beforeEach(async ({ page }) => page.setViewportSize({ width, height }));

    test("a 502 retries on its own and opens the latest session", async ({ page }) => {
      const list = await holdList(page, fresh, 502);
      await page.goto("/");
      await expect(page.getByRole("alert")).toHaveText("Couldn't load your sessions. Retrying…");
      await expect(retry(page)).toBeVisible();
      await expect.poll(list.calls).toBe(2);
      list.release();
      await expect(heading(page, newest.title)).toBeVisible();
      await expect(retry(page)).toHaveCount(0);
    });

    test("Retry now requests the list immediately", async ({ page }) => {
      // Click on the first error render, before a remote CDP round trip could miss the backoff.
      // Only a fetch dispatched by that click succeeds; a later timer cannot make the test pass.
      await page.addInitScript(() => {
        const observer = new MutationObserver(() => {
          const button = [...document.querySelectorAll("button")].find(
            (item) => item.textContent.trim() === "Retry now",
          );

          if (!button) return;
          observer.disconnect();
          const fetch = window.fetch;
          window.fetch = (input, init) => {
            const headers = new Headers(init?.headers);
            headers.set("X-Test-Retry-Click", "1");

            return fetch(input, { ...init, headers });
          };

          button.click();
          window.fetch = fetch;
        });

        observer.observe(document, { childList: true, subtree: true });
      });
      let calls = 0;
      await page.route("**/api/sessions*", (route) => {
        calls++;

        return route.request().headers()["x-test-retry-click"]
          ? route.fulfill({ json: fresh })
          : route.fulfill({ status: 502, json: { error: "List unavailable" } });
      });
      await page.goto("/");
      await expect(heading(page, newest.title)).toBeVisible();
      expect(calls).toBe(2);
    });

    test("a slow empty list loads before inviting the owner to get started", async ({ page }) => {
      let onboarding = 0;
      await page.route("**/api/integrations/github/onboarding", (route) => {
        expect(route.request().method()).toBe("GET");
        onboarding++;

        return route.fulfill({
          json: {
            accounts: [],
            installations: [],
            enrolled: 0,
            missingPermissions: [],
            missingEvents: [],
          },
        });
      });
      await page.addInitScript(recordEmptyStates);
      const list = await holdList(page, []);
      await page.goto("/");
      await expect.poll(list.calls).toBe(1);
      await page.waitForTimeout(3_000);
      await expect(page.getByText("Loading sessions…", { exact: true })).toBeVisible();

      if (width === 390) await page.getByRole("button", { name: "Open navigation" }).click();
      await expect(page.locator(".sidebar-skeleton").first()).toBeVisible();
      const checklist = page.getByRole("region", { name: "Get dolly ready" });
      const dialog = page.getByRole("dialog", { name: "New session" });
      expect(
        await page.evaluate(() => document.documentElement.dataset.prematureState),
      ).toBeUndefined();
      expect(onboarding).toBe(0);
      list.release();
      await dialog.press("Escape");
      await expect(checklist).toBeVisible();
      expect(onboarding).toBe(1);
      await expect(page.locator(".sidebar-skeleton")).toHaveCount(0);
    });

    test("a remembered conversation survives failed sync until fresh data disproves it", async ({
      page,
    }) => {
      await remember(page, fresh);
      const list = await holdList(page, [newest], 502);
      await page.goto("/");
      await expect(page.getByRole("alert")).toContainText("Could not sync sessions");
      await expect(heading(page, older.title)).toBeVisible();
      await expect(page.getByText("Prompt for older")).toBeVisible();
      expect(await page.evaluate(() => location.pathname)).toBe("/");
      await expect.poll(list.calls).toBe(2);
      list.release();
      await expect(heading(page, newest.title)).toBeVisible();
      await expect(page).toHaveURL("/workspace/newest/session/newest");
      await expect(page.getByRole("alert")).toHaveCount(0);
    });

    test("a cached root left for Feed revalidates its archived selection on Back", async ({
      page,
    }) => {
      await remember(page, fresh);
      const list = await holdList(page, [newest, { ...older, archived: true }]);
      let openedNewest = 0;
      await page.routeWebSocket("**/api/sessions/newest/events", (socket) => {
        openedNewest++;
        socket.send(JSON.stringify({ entries: [], docs: {} }));
      });
      await page.goto("/");
      await expect(heading(page, older.title)).toBeVisible();
      await expect.poll(list.calls).toBe(1);

      if (width === 390) await page.getByRole("button", { name: "Open navigation" }).click();
      await page.getByRole("link", { name: "Feed", exact: true }).click();
      const feed = page.locator(".feed-list");
      await expect(feed).toContainText(older.title);
      list.release();
      await expect(feed).not.toContainText(older.title);
      await expect(feed).toContainText(newest.title);
      await expect(page).toHaveURL("/feed");
      expect(openedNewest).toBe(0);
      await page.evaluate(recordEmptyStates);
      await page.evaluate(() => history.back());
      await expect(heading(page, newest.title)).toBeVisible();
      await expect(page).toHaveURL("/workspace/newest/session/newest");
      await expect.poll(() => openedNewest).toBe(1);
      expect(
        await page.evaluate(() => document.documentElement.dataset.prematureState),
      ).toBeUndefined();
      expect(list.calls()).toBe(1);
    });

    test("a cached root merges an early transcript timestamp with fresh server rows", async ({
      page,
    }) => {
      await remember(page, [...fresh, session("gone", "Deleted elsewhere")]);
      const edited = { ...newest, title: "Renamed elsewhere", archived: true };
      const list = await holdList(page, [older, edited]);
      const transcript = Promise.withResolvers<void>();
      await page.routeWebSocket("**/api/sessions/older/events", async (socket) => {
        await transcript.promise;
        socket.send(
          JSON.stringify({
            entries: [
              {
                id: 1,
                kind: "pi.user",
                model: [{ role: "user", content: "New prompt", timestamp: 42 }],
              },
            ],
            docs: {},
          }),
        );
      });

      const cached = async () =>
        readSessionCache(
          await page.evaluate(() => localStorage.getItem("dolly.sessions.cache.v2") ?? ""),
        )?.rows ?? [];

      await page.goto("/");
      await expect.poll(list.calls).toBe(1);
      transcript.resolve();
      await expect
        .poll(async () => (await cached()).find((row) => row.id === older.id)?.updatedAt)
        .toBe(42);
      list.release();
      await expect(page).toHaveURL("/workspace/older/session/older");
      const rows = await cached();
      expect(rows.map((row) => row.id).sort()).toEqual([newest.id, older.id]);
      expect(rows.find((row) => row.id === edited.id)).toMatchObject(edited);
      expect(rows.find((row) => row.id === older.id)?.updatedAt).toBe(42);
      expect(list.calls()).toBe(1);
    });

    for (const cached of [false, true]) {
      test(`a deep link waits for its own conversation ${cached ? "despite a cached remembered session" : "with no cache"}`, async ({
        page,
      }) => {
        const url = "/workspace/older/session/older";
        await remember(page, cached ? [newest] : [], newest.id);
        const list = await holdList(page, fresh);
        await page.goto(url);
        await expect(page.getByText("Loading conversation…")).toBeVisible();
        await expect(heading(page, newest.title)).toHaveCount(0);
        list.release();
        await expect(heading(page, older.title)).toBeVisible();
        await expect(page.getByText("Prompt for older")).toBeVisible();
        await expect(page).toHaveURL(url);
      });
    }

    for (const dest of ["Feed", "Settings"] as const) {
      test(`a pending list does not navigate away from ${dest}`, async ({ page }) => {
        const list = await holdList(page, fresh);
        await page.goto("/");
        await expect.poll(list.calls).toBe(1);

        if (width === 390) await page.getByRole("button", { name: "Open navigation" }).click();
        await page
          .getByRole(dest === "Feed" ? "link" : "button", { name: dest, exact: true })
          .click();
        const url = dest === "Feed" ? /\/feed$/ : /\/settings\/account$/;
        await expect(page).toHaveURL(url);

        // The router may publish the address before Settings has mounted.
        if (dest === "Settings") await expect(heading(page, "Account")).toBeVisible();
        list.release();
        await list.delivered;

        if (dest === "Feed") await expect(page.locator(".feed-list")).toContainText(newest.title);
        else await expect(heading(page, "Account")).toBeVisible();
        await expect(page).toHaveURL(url);
      });
    }
  });
}
