import { expect, test, type Page, type WebSocketRoute } from "./browser";

import { readSessionCache } from "../src/lib/api";

const cache = async (page: Page) =>
  readSessionCache(
    await page.evaluate(() => localStorage.getItem("dolly.sessions.cache.v3") ?? ""),
  );

const task = { id: "task", model: "gpt-6-sol", repository: "", title: "Original", updatedAt: 1 };
let connected = Promise.withResolvers<WebSocketRoute>();
let version = 1;
let reads: string[] = [];

async function holdDebounces(page: Page) {
  await page.addInitScript(() => {
    const browser: Window = window;
    const nativeTimeout = browser.setTimeout.bind(browser);
    const nativeClear = browser.clearTimeout.bind(browser);
    const waiting = new Map<number, () => void>();
    let next = 0;

    browser.setTimeout = (callback, delay, ...args) => {
      if (delay !== 75 || !(callback instanceof Function))
        return nativeTimeout(callback, delay, ...args);
      const id = --next;
      waiting.set(id, () => callback(...args));

      return id;
    };

    browser.clearTimeout = (id) => {
      if (id === undefined || !waiting.delete(id)) nativeClear(id);
    };

    window.addEventListener("test:session-debounce", () => {
      document.documentElement.dataset.flushedDebounces = String(waiting.size);

      const timers = Array.from(waiting);

      for (const [id, callback] of timers) if (waiting.delete(id)) callback();
    });
  });

  return () =>
    page.evaluate(() => {
      window.dispatchEvent(new Event("test:session-debounce"));

      return Number(document.documentElement.dataset.flushedDebounces);
    });
}

test.beforeEach(async ({ page }) => {
  connected = Promise.withResolvers<WebSocketRoute>();
  reads = [];
  version = 1;
  await page.routeWebSocket("**/api/events", (socket) => {
    connected.resolve(socket);
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());

    if (url.pathname === "/api/auth")
      return route.fulfill({
        json: {
          github: {
            connected: true,
            owner: "octocat",
            appSlug: "test",
            installUrl: "",
            settingsUrl: "",
            ingress: null,
            senders: [],
          },
          ownerClaimed: true,
          user: { login: "octocat" },
        },
      });

    if (url.pathname === "/api/sessions") {
      const scope = url.searchParams.get("scope");
      reads.push(`${scope}:${route.request().headers()["if-none-match"] ?? "none"}`);

      return route.fulfill({
        json:
          scope === "active"
            ? [{ ...task, activity: "old activity", sidebarParentId: "projected" }]
            : [],
        headers: { ETag: `"${version}:${scope}"` },
      });
    }

    return route.fulfill({ json: { state: "connected" } });
  });
});

for (const format of ["v2", "v1"] as const) {
  for (const firstFails of [false, true]) {
    test(`starts with a fresh list from ${format}${firstFails ? " when the first request fails" : ""}`, async ({
      page,
    }) => {
      const oldTitle = "Previously saved example";
      const current = { ...task, title: "Current server example" };

      await page.addInitScript(
        ({ format, row }) => {
          const seeded = "test:saved-list-seeded";

          if (sessionStorage.getItem(seeded) === null) {
            sessionStorage.setItem(seeded, "yes");

            if (format === "v2") {
              localStorage.setItem(
                "dolly.sessions.cache.v2",
                JSON.stringify({ rows: [row], version: 40, activeCount: 1 }),
              );
            } else {
              localStorage.setItem("dolly.sessions.cache.v1", JSON.stringify([row]));
              localStorage.setItem("dolly.sessions.version.v1", "40");
            }
          }

          new MutationObserver((changes) => {
            if (
              document.body?.textContent.includes(row.title) ||
              changes.some(
                (change) =>
                  [...change.addedNodes].some((node) => node.textContent?.includes(row.title)) ||
                  change.oldValue?.includes(row.title),
              )
            )
              document.documentElement.dataset.oldListRendered = "yes";
          }).observe(document, {
            subtree: true,
            childList: true,
            characterData: true,
            characterDataOldValue: true,
          });
        },
        { format, row: { ...task, id: "old-task", title: oldTitle } },
      );

      const first = Promise.withResolvers<void>();
      const retry = Promise.withResolvers<void>();
      const revalidate = Promise.withResolvers<void>();
      const revalidated = Promise.withResolvers<void>();
      const validators: (string | undefined)[] = [];
      let reloading = false;

      await page.route("**/api/sessions?scope=active", async (route) => {
        validators.push(route.request().headers()["if-none-match"]);

        if (reloading) {
          await revalidate.promise;
          await route.fulfill({ status: 304, headers: { ETag: '"41:active"' } });
          revalidated.resolve();

          return;
        }

        if (validators.length === 1) {
          await first.promise;

          if (firstFails)
            return route.fulfill({ status: 502, json: { error: "List unavailable" } });
        } else await retry.promise;

        return route.fulfill({ json: [current], headers: { ETag: '"41:active"' } });
      });

      const noOldTitle = async () => {
        await page.afterPaint();
        await expect(page.getByText(oldTitle, { exact: true })).toHaveCount(0);
        expect(
          await page.evaluate(() => document.documentElement.dataset.oldListRendered),
        ).toBeUndefined();
      };

      const oldKeys = () =>
        page.evaluate(() => [
          localStorage.getItem("dolly.sessions.cache.v2"),
          localStorage.getItem("dolly.sessions.cache.v1"),
          localStorage.getItem("dolly.sessions.version.v1"),
        ]);

      const currentHeading = page.getByRole("heading", { name: current.title, exact: true });

      try {
        await page.goto("/");
        await expect.poll(() => validators.length).toBe(1);
        await noOldTitle();
        expect(validators).toEqual([undefined]);
        expect(await oldKeys()).toEqual([null, null, null]);
        first.resolve();

        if (firstFails) {
          await expect(page.getByRole("alert")).toContainText("Couldn't load your sessions");
          await noOldTitle();
          expect(await oldKeys()).toEqual([null, null, null]);
          await page.getByRole("button", { name: "Retry now" }).click();
          await expect.poll(() => validators).toEqual([undefined, undefined]);
          retry.resolve();
        }

        await expect(currentHeading).toBeVisible();
        await noOldTitle();
        expect(await oldKeys()).toEqual([null, null, null]);
        await expect
          .poll(async () => {
            const saved = readSessionCache(
              await page.evaluate(() => localStorage.getItem("dolly.sessions.cache.v3") ?? ""),
            );

            return { titles: saved?.rows.map((row) => row.title), proof: saved?.proof };
          })
          .toEqual({ titles: [current.title], proof: { version: 41, activeCount: 1 } });

        const offered = [...validators, '"41:active"'];

        reloading = true;

        await page.reload();
        await expect.poll(() => validators).toEqual(offered);
        await expect(currentHeading).toBeVisible();
        revalidate.resolve();

        await revalidated.promise;
        await noOldTitle();
        await expect(currentHeading).toBeVisible();
        expect(validators).toEqual(offered);
      } finally {
        first.resolve();
        retry.resolve();
        revalidate.resolve();
      }
    });
  }
}

test("loads the server list when browser storage cannot be read or written", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Storage unavailable", "SecurityError");
      },
    });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  expect(reads).toEqual(["active:none"]);

  await page.reload();
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  expect(reads).toEqual(["active:none", "active:none"]);
});

async function watchUnexpectedTitle(page: Page, title: string) {
  await page.addInitScript((title) => {
    new MutationObserver((changes) => {
      if (
        document.body?.textContent.includes(title) ||
        changes.some(
          (change) =>
            [...change.addedNodes].some((node) => node.textContent?.includes(title)) ||
            change.oldValue?.includes(title),
        )
      )
        document.documentElement.dataset.unexpectedTitleRendered = "yes";
    }).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      characterDataOldValue: true,
    });
  }, title);

  return async () => {
    await page.afterPaint();
    await expect(page.getByText(title, { exact: true })).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.dataset.unexpectedTitleRendered),
    ).toBeUndefined();
  };
}

test("ignores the old saved list when browser storage refuses to remove it", async ({ page }) => {
  const old = { ...task, id: "old-task", title: "Previously saved example" };
  const noOldTitle = await watchUnexpectedTitle(page, old.title);

  await page.addInitScript((row) => {
    const key = "dolly.sessions.cache.v2";
    localStorage.setItem(key, JSON.stringify({ rows: [row], version: 40, activeCount: 1 }));
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (name) {
      if (name === key) {
        document.documentElement.dataset.refusedCacheRemoval = "yes";

        throw new DOMException("Storage removal refused", "SecurityError");
      }

      remove.call(this, name);
    };
  }, old);

  const release = Promise.withResolvers<void>();

  await page.route("**/api/sessions?scope=active", async (route) => {
    reads.push(`active:${route.request().headers()["if-none-match"] ?? "none"}`);
    await release.promise;

    return route.fulfill({ json: [task], headers: { ETag: '"1:active"' } });
  });

  try {
    await page.goto("/");
    await expect.poll(() => reads).toEqual(["active:none"]);
    await noOldTitle();
    expect(await page.evaluate(() => document.documentElement.dataset.refusedCacheRemoval)).toBe(
      "yes",
    );
    expect(await page.evaluate(() => localStorage.getItem("dolly.sessions.cache.v2"))).toContain(
      old.title,
    );
  } finally {
    release.resolve();
  }

  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await noOldTitle();
  expect(reads).toEqual(["active:none"]);
});

test("replaces held rows, skips unloaded rows and coalesces version invalidations", async ({
  page,
}) => {
  const flush = await holdDebounces(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 1,
      version: 2,
      rows: [{ ...task, title: "Renamed" }],
    }),
  );
  await expect(page.getByRole("heading", { name: "Renamed", exact: true })).toBeVisible();
  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 2,
      version: 3,
      sessions: [{ id: "not-loaded", activity: "Working" }],
    }),
  );
  await expect.poll(async () => (await cache(page))?.proof?.version).toBe(3);
  expect((await cache(page))?.rows).toEqual([
    { ...task, title: "Renamed", sidebarParentId: "projected" },
  ]);
  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 3,
      version: 4,
      rows: [{ ...task, id: "other-scope" }],
      activities: [{ id: task.id, activity: "Mixed activity" }],
    }),
  );
  await expect.poll(async () => (await cache(page))?.rows[0]?.activity).toBe("Mixed activity");
  expect(reads).toEqual(["active:none"]);
  version = 7;

  for (let i = 5; i <= 7; i++)
    (await connected.promise).send(JSON.stringify({ type: "sessions", version: i }));
  await flush();
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await expect.poll(async () => (await cache(page))?.proof?.version).toBe(7);
  await flush();
  await page.afterPaint();
  expect(reads).toEqual(["active:none", 'active:"4:active"']);
});

test("uses a weak scoped ETag on the next conditional read, not a different scope's tag", async ({
  page,
}) => {
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions*", (route) => {
    validators.push(route.request().headers()["if-none-match"]);

    if (validators.length === 2)
      return route.fulfill({ status: 304, headers: { ETag: 'W/"42:active"' } });
    const tag = validators.length === 1 ? 'W/"42:active"' : '"900:archived"';

    return route.fulfill({ json: [task], headers: { ETag: tag } });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await focus();
  await expect.poll(() => validators.length).toBe(2);

  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 42,
      version: 43,
      rows: [{ ...task, title: "Confirmed" }],
    }),
  );
  await expect(page.getByRole("heading", { name: "Confirmed", exact: true })).toBeVisible();
  await focus();
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await focus();
  await expect.poll(() => validators).toEqual([undefined, '"42:active"', '"43:active"', undefined]);
});

test("a full response newer than a racing delta installs its body, not just its validator", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/sessions*", async (route) => {
    started.resolve();
    await release.promise;

    return route.fulfill({ json: [{ ...task, title: "Newest" }], headers: { ETag: '"3:active"' } });
  });

  try {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await started.promise;
    (await connected.promise).send(
      JSON.stringify({
        type: "sessions",
        previous: 1,
        version: 2,
        rows: [{ ...task, title: "Intermediate" }],
      }),
    );
    await expect(page.getByRole("heading", { name: "Intermediate", exact: true })).toBeVisible();
  } finally {
    release.resolve();
  }

  await expect(page.getByRole("heading", { name: "Newest", exact: true })).toBeVisible();
});

test("a refused list ignores feed, poll and focus noise until focus returns", async ({ page }) => {
  const flush = await holdDebounces(page);
  await page.addInitScript(() => {
    const browser: Window = window;
    const interval = browser.setInterval.bind(browser);
    browser.setInterval = (callback, delay, ...args) => {
      if (delay === 60_000 && callback instanceof Function)
        window.addEventListener("test:session-poll", () => callback(...args));

      return interval(callback, delay, ...args);
    };
  });
  let calls = 0;
  await page.route("**/api/sessions*", (route) =>
    ++calls === 1
      ? route.fulfill({ status: 403, json: { error: "Refused" } })
      : route.fulfill({ json: [task] }),
  );
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("Could not sync sessions");
  (await connected.promise).send(JSON.stringify({ type: "sessions", version: 2 }));
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("test:session-poll"));
    window.dispatchEvent(new Event("test:session-poll"));
  });
  await flush();
  await page.afterPaint();
  expect(calls).toBe(1);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
});

test("a first archived read racing a delta catches up; a later lazy read keeps its validator", async ({
  page,
}) => {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const archived = { ...task, id: "archive", title: "Archived task", archived: true };
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions?scope=archived", async (route) => {
    validators.push(route.request().headers()["if-none-match"]);
    const captured = version;

    if (validators.length === 1) {
      started.resolve();
      await release.promise;
    }

    return route.fulfill({
      json: [{ ...archived, title: `Archive v${captured}` }],
      headers: { ETag: `"${captured}:archived"` },
    });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const archive = page.getByRole("button", { name: /Archived workspaces/ });

  try {
    await archive.click();
    await started.promise;
    version = 2;
    (await connected.promise).send(
      JSON.stringify({
        type: "sessions",
        previous: 1,
        version,
        rows: [archived],
      }),
    );
    await expect.poll(async () => (await cache(page))?.proof?.version).toBe(2);
  } finally {
    release.resolve();
  }

  await expect(page.getByRole("navigation", { name: "Workspaces", exact: true })).toContainText(
    "Archive v2",
  );
  await page.getByRole("button", { name: "Back to recent" }).click();
  version = 3;
  (await connected.promise).send(
    JSON.stringify({ type: "sessions", previous: 2, version, sessions: [{ id: task.id }] }),
  );
  await expect.poll(async () => (await cache(page))?.proof?.version).toBe(3);
  version = 4;
  (await connected.promise).send(JSON.stringify({ type: "sessions", version }));
  await expect.poll(async () => (await cache(page))?.proof?.version).toBe(4);
  expect(validators).toEqual([undefined, undefined]);
  await archive.click();
  await expect(page.getByRole("navigation", { name: "Workspaces", exact: true })).toContainText(
    "Archive v4",
  );
  expect(validators).toEqual([undefined, undefined, '"3:archived"']);
});

test("a cached startup validates first and coalesces the feed burst its 304 didn't cover", async ({
  page,
}) => {
  const flush = await holdDebounces(page);
  await page.addInitScript((row) => {
    localStorage.setItem(
      "dolly.sessions.cache.v3",
      JSON.stringify({ rows: [row], version: 40, activeCount: 1 }),
    );
  }, task);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions*", async (route) => {
    validators.push(route.request().headers()["if-none-match"]);

    if (validators.length === 1) {
      await first.promise;

      return route.fulfill({ status: 304, headers: { ETag: '"40:active"' } });
    }

    await second.promise;

    return route.fulfill({
      json: [{ ...task, title: "Authoritative" }],
      headers: { ETag: '"46:active"' },
    });
  });

  try {
    await page.goto("/");
    await expect.poll(() => validators.length).toBe(1);
    (await connected.promise).send(
      JSON.stringify({
        type: "sessions",
        previous: 40,
        version: 41,
        rows: [{ ...task, title: "Provisional" }],
      }),
    );
    (await connected.promise).send(JSON.stringify({ type: "sessions", version: 42 }));
    first.resolve();
    await expect.poll(async () => (await flush()) > 0).toBe(true);
    await expect.poll(() => validators.length).toBe(2);

    for (let v = 43; v <= 46; v++)
      (await connected.promise).send(JSON.stringify({ type: "sessions", version: v }));
    await page.evaluate(() => document.readyState);
    second.resolve();
    await expect(page.getByRole("heading", { name: "Authoritative", exact: true })).toBeVisible();
    await flush();
    await page.afterPaint();
    expect(validators).toEqual(['"40:active"', '"40:active"']);
  } finally {
    first.resolve();
    second.resolve();
  }
});

test("keeps Archived when it finishes before same-version Active startup", async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const archive = { ...task, id: "old", title: "Earlier work", archived: true };
  let archivedReads = 0;
  await page.route("**/api/sessions?scope=active", async (route) => {
    await release.promise;

    return route.fulfill({ json: [task], headers: { ETag: '"1:active"' } });
  });
  await page.route("**/api/sessions?scope=archived", (route) => {
    archivedReads++;

    return route.fulfill({ json: [archive], headers: { ETag: '"1:archived"' } });
  });
  const navigation = page.getByRole("navigation", { name: "Workspaces", exact: true });

  try {
    await page.goto("/");
    await page.getByRole("button", { name: /Archived workspaces/ }).click();
    await expect(navigation).toContainText(archive.title);
  } finally {
    release.resolve();
  }

  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await expect(navigation).toContainText(archive.title);
  expect(archivedReads).toBe(1);
});

test("retries a discarded Pinned refresh after a concurrent Archived refusal", async ({ page }) => {
  const review = {
    ...task,
    id: "review",
    title: "Pinned review",
    automation: "review",
    pinnedAt: 1,
  };

  const release = Promise.withResolvers<void>();
  const pinned: (string | undefined)[] = [];
  const archived: (string | undefined)[] = [];
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      const response = await fetch(input, init);

      if (response.headers.get("X-Test-Discarded-Pinned") === "true") {
        const text = response.text.bind(response);
        response.text = async () => {
          const body = await text();
          document.documentElement.dataset.discardedPinnedRead = "true";

          return body;
        };
      }

      return response;
    };
  });
  await page.route("**/api/sessions?scope=active", (route) => {
    const headers = { ETag: `"${version}:active"`, "X-Dolly-Pinned": version === 1 ? "1" : "0" };

    return route.request().headers()["if-none-match"] === headers.ETag
      ? route.fulfill({ status: 304, headers })
      : route.fulfill({ json: [task], headers });
  });
  await page.route("**/api/sessions?scope=pinned", async (route) => {
    pinned.push(route.request().headers()["if-none-match"]);

    const held = pinned.length === 2;

    if (held) await release.promise;

    return route.fulfill({
      json: version === 1 ? [review] : [],
      headers: { ETag: `"${version}:pinned"`, "X-Test-Discarded-Pinned": String(held) },
    });
  });
  await page.route("**/api/sessions?scope=archived", (route) => {
    archived.push(route.request().headers()["if-none-match"]);

    return archived.length === 2
      ? route.fulfill({ status: 403, json: { error: "Refused" } })
      : route.fulfill({ json: [], headers: { ETag: `"${version}:archived"` } });
  });

  try {
    await page.goto("/");
    await expect
      .poll(() =>
        page.evaluate(
          (title) => localStorage.getItem("dolly.sessions.cache.v3")?.includes(title),
          review.title,
        ),
      )
      .toBe(true);
    await page.getByRole("button", { name: /Archived workspaces/ }).click();
    await expect.poll(() => archived.length).toBe(1);
    version = 2;
    (await connected.promise).send(JSON.stringify({ type: "sessions", version }));
    await expect(page.getByRole("alert")).toContainText("Refused");
    await expect.poll(() => pinned.length).toBe(2);
  } finally {
    release.resolve();
  }

  await expect(page.locator("html")).toHaveAttribute("data-discarded-pinned-read", "true");
  await page.afterPaint();
  expect(pinned).toEqual([undefined, '"1:pinned"']);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => pinned).toEqual([undefined, '"1:pinned"', '"1:pinned"']);
  await expect
    .poll(() =>
      page.evaluate(
        (title) => localStorage.getItem("dolly.sessions.cache.v3")?.includes(title),
        review.title,
      ),
    )
    .toBe(false);
});

test("accepts Active startup after the server resets below the cached validator", async ({
  page,
}) => {
  const flush = await holdDebounces(page);
  await page.addInitScript((row) => {
    localStorage.setItem(
      "dolly.sessions.cache.v3",
      JSON.stringify({ rows: [{ ...row, title: "Before reset" }], version: 200, activeCount: 1 }),
    );
  }, task);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await expect.poll(async () => (await cache(page))?.proof?.version).toBe(1);
  await flush();
  await page.afterPaint();
  expect(reads).toEqual(['active:"200:active"']);
});

test("legacy zero and unversioned responses never become conditional list requests", async ({
  page,
}) => {
  await page.addInitScript((row) => {
    localStorage.setItem("dolly.sessions.cache.v1", JSON.stringify([row]));

    localStorage.setItem("dolly.sessions.version.v1", "0");
  }, task);
  const validators: (string | undefined)[] = [];
  const tags = ['"0:active"', undefined, 'W/"42:active"', '"43:active"'];
  await page.route("**/api/sessions?scope=active", (route) => {
    const tag = tags[validators.length];
    validators.push(route.request().headers()["if-none-match"]);

    return route.fulfill({
      json: [{ ...task, title: `Body ${validators.length}` }],
      headers: tag ? { ETag: tag } : {},
    });
  });
  await page.goto("/");

  for (let call = 1; call <= tags.length; call++) {
    await expect(page.getByRole("heading", { name: `Body ${call}`, exact: true })).toBeVisible();

    if (call < tags.length) await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  }

  expect(validators).toEqual([undefined, undefined, undefined, '"42:active"']);
  expect(await page.evaluate(() => localStorage.getItem("dolly.sessions.version.v1"))).toBeNull();
});

for (const body of [
  null,
  '[{"id":"malformed"}]',
  JSON.stringify([{ ...task, title: "Legacy example" }]),
]) {
  test(`discards a separate legacy version and any associated rows: ${body}`, async ({ page }) => {
    await page.addInitScript((serialized) => {
      if (serialized !== null) localStorage.setItem("dolly.sessions.cache.v1", serialized);
      localStorage.setItem("dolly.sessions.version.v1", "42");
    }, body);
    const release = Promise.withResolvers<void>();

    await page.route("**/api/sessions?scope=active", async (route) => {
      reads.push(`active:${route.request().headers()["if-none-match"] ?? "none"}`);
      await release.promise;

      return route.fulfill({ json: [task], headers: { ETag: '"1:active"' } });
    });

    try {
      await page.goto("/");
      await expect.poll(() => reads).toEqual(["active:none"]);
      await expect(page.getByText("Legacy example", { exact: true })).toHaveCount(0);
      expect(
        await page.evaluate(() => [
          localStorage.getItem("dolly.sessions.cache.v1"),
          localStorage.getItem("dolly.sessions.version.v1"),
        ]),
      ).toEqual([null, null]);
    } finally {
      release.resolve();
    }

    await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
    await expect(page.getByText("Legacy example", { exact: true })).toHaveCount(0);
    expect(reads).toEqual(["active:none"]);
  });
}

test("an unsolicited 304 cannot confirm a legacy zero cache", async ({ page }) => {
  await page.addInitScript((row) => {
    localStorage.setItem("dolly.sessions.cache.v1", JSON.stringify([row]));
    localStorage.setItem("dolly.sessions.version.v1", "0");
  }, task);
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions?scope=active", (route) => {
    validators.push(route.request().headers()["if-none-match"]);

    if (validators.length === 1) return route.fulfill({ status: 304 });

    return route.fulfill({
      json: [{ ...task, title: "Recovered" }],
      headers: { ETag: '"7:active"' },
    });
  });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Recovered", exact: true })).toBeVisible();
  expect(validators).toEqual([undefined, undefined]);
});

test("a failed cache write drops the stored proof and reload fetches the body", async ({
  page,
}) => {
  const offered: (string | undefined)[] = [];
  await page.route("**/api/sessions?scope=active", (route) => {
    offered.push(route.request().headers()["if-none-match"]);
    const v = Math.min(40 + offered.length, 43);

    return route.fulfill({
      json: [{ ...task, title: `Version ${v}` }],
      headers: { ETag: `"${v}:active"` },
    });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Version 41", exact: true })).toBeVisible();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "dolly.sessions.cache.v3") throw new DOMException("Full", "QuotaExceededError");
      set.call(this, key, value);
    };

    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("heading", { name: "Version 42", exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("dolly.sessions.cache.v3"))).toBeNull();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("heading", { name: "Version 43", exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { name: "Version 43", exact: true })).toBeVisible();
  expect(offered).toEqual([undefined, '"41:active"', undefined, undefined]);
  expect((await cache(page))?.proof?.version).toBe(43);
});

test("new and legacy writers cannot pair one tab's body with another tab's validator", async ({
  page,
}) => {
  const otherTitle = "Other tab";
  const noOtherTitle = await watchUnexpectedTitle(page, otherTitle);

  await page.addInitScript(
    ({ row, otherTitle }) => {
      const key = "dolly.sessions.cache.v3";
      localStorage.setItem(key, JSON.stringify({ rows: [row], version: 40, activeCount: 1 }));
      const get = Storage.prototype.getItem;
      Storage.prototype.getItem = function (name) {
        const result = get.call(this, name);

        if (name === key) {
          Storage.prototype.getItem = get;
          const other = [{ ...row, title: otherTitle }];
          localStorage.setItem(key, JSON.stringify({ rows: other, version: 41, activeCount: 1 }));
          localStorage.setItem("dolly.sessions.cache.v1", JSON.stringify(other));
          localStorage.setItem("dolly.sessions.version.v1", "41");
        }

        return result;
      };
    },
    { row: task, otherTitle },
  );
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions?scope=active", (route) => {
    validators.push(route.request().headers()["if-none-match"]);

    return route.fulfill({ status: 304, headers: { ETag: '"40:active"' } });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  expect(validators).toEqual(['"40:active"']);
  await noOtherTitle();
  expect(await page.evaluate(() => localStorage.getItem("dolly.sessions.version.v1"))).toBe("41");
});

for (const entry of [
  { rows: [task], version: 0 },
  { rows: [task], version: "bogus" },
  { rows: [{ id: task.id }], version: 42 },
]) {
  test(`removes an unusable snapshot before the list answers: ${JSON.stringify(entry)}`, async ({
    page,
  }) => {
    await page.addInitScript((snapshot) => {
      localStorage.setItem("dolly.sessions.cache.v3", JSON.stringify(snapshot));
      localStorage.setItem("dolly.sessions.version.v1", "bogus");
    }, entry);
    const gate = Promise.withResolvers<void>();
    const validators: (string | undefined)[] = [];
    await page.route("**/api/sessions?scope=active", async (route) => {
      validators.push(route.request().headers()["if-none-match"]);
      await gate.promise;

      return route.fulfill({ json: [task], headers: { ETag: '"45:active"' } });
    });

    try {
      await page.goto("/");
      await expect.poll(() => validators).toEqual([undefined]);
      expect(
        await page.evaluate(() => [
          localStorage.getItem("dolly.sessions.cache.v3"),
          localStorage.getItem("dolly.sessions.version.v1"),
        ]),
      ).toEqual([null, null]);
    } finally {
      gate.resolve();
    }

    await expect.poll(async () => (await cache(page))?.proof?.version).toBe(45);
  });
}

test("Active membership follows the server for a readonly work row, including order and local edits across reload", async ({
  page,
}) => {
  const readonlyWork = { ...task, automation: "review", updatedAt: 2 };
  const other = { ...task, id: "other", title: "Other work", updatedAt: 4 };

  const archived = {
    ...task,
    id: "archive",
    title: "Archived work",
    archived: true,
    updatedAt: 10,
  };

  const updated = { ...readonlyWork, updatedAt: 6 };
  const validators: (string | undefined)[] = [];
  let transcript: WebSocketRoute | undefined;
  await page.routeWebSocket("**/api/sessions/task/events", (socket) => {
    transcript = socket;
    socket.send(JSON.stringify({ entries: [], docs: {} }));
  });
  await page.route("**/api/sessions?scope=active", (route) => {
    validators.push(route.request().headers()["if-none-match"]);

    if (validators.length === 2)
      return route.fulfill({ status: 304, headers: { ETag: '"2:active"' } });
    const first = validators.length === 1;

    return route.fulfill({
      json: first ? [other, readonlyWork] : [updated, other],
      headers: { ETag: first ? '"1:active"' : '"2:active"' },
    });
  });
  await page.route("**/api/sessions?scope=archived", (route) =>
    route.fulfill({ json: [archived], headers: { ETag: '"1:archived"' } }),
  );
  await page.goto("/session/task");
  await expect.poll(async () => (await cache(page))?.proof?.activeCount).toBe(2);
  await page.getByRole("button", { name: /Archived workspaces/ }).click();
  await expect.poll(async () => (await cache(page))?.rows.length).toBe(3);
  (await connected.promise).send(
    JSON.stringify({ type: "sessions", previous: 1, version: 2, rows: [updated] }),
  );
  await expect.poll(async () => (await cache(page))?.proof?.version).toBe(2);
  expect((await cache(page))?.rows.map((row) => row.id)).toEqual([task.id, other.id, archived.id]);
  transcript = undefined;
  await page.reload();
  await expect.poll(() => validators).toEqual([undefined, '"2:active"']);
  await expect.poll(() => Boolean(transcript)).toBe(true);

  transcript!.send(
    JSON.stringify({
      entries: [
        {
          id: 1,
          kind: "pi.user",
          model: [{ role: "user", content: "Local update", timestamp: 20 }],
        },
      ],
      docs: {},
    }),
  );
  await expect.poll(async () => (await cache(page))?.rows[0]?.updatedAt).toBe(20);
  expect((await cache(page))?.proof).toBeUndefined();
  await page.reload();
  await expect.poll(() => validators).toEqual([undefined, '"2:active"', undefined]);
  await expect.poll(async () => (await cache(page))?.rows[0]?.updatedAt).toBe(6);
});

test("a startup 304 that lost its Active proof immediately catches up without a validator", async ({
  page,
}) => {
  await page.addInitScript((row) => {
    localStorage.setItem(
      "dolly.sessions.cache.v3",
      JSON.stringify({ rows: [row], version: 40, activeCount: 1 }),
    );
  }, task);
  const transcript = Promise.withResolvers<WebSocketRoute>();
  await page.routeWebSocket("**/api/sessions/task/events", (socket) => {
    transcript.resolve(socket);
  });
  const release = Promise.withResolvers<void>();
  const offered: (string | undefined)[] = [];
  await page.route("**/api/sessions?scope=active", async (route) => {
    offered.push(route.request().headers()["if-none-match"]);

    if (offered.length === 1) {
      await release.promise;

      return route.fulfill({ status: 304, headers: { ETag: '"40:active"' } });
    }

    return route.fulfill({
      json: [{ ...task, title: "Current body", updatedAt: 20 }],
      headers: { ETag: '"41:active"' },
    });
  });

  try {
    await page.goto("/session/task");
    await expect.poll(() => offered).toEqual(['"40:active"']);
    (await transcript.promise).send(
      JSON.stringify({
        entries: [
          {
            id: 1,
            kind: "pi.user",
            model: [{ role: "user", content: "New prompt", timestamp: 20 }],
          },
        ],
        docs: {},
      }),
    );
    await expect.poll(async () => (await cache(page))?.rows[0]?.updatedAt).toBe(20);
    expect((await cache(page))?.proof).toBeUndefined();
  } finally {
    release.resolve();
  }

  await expect.poll(() => offered).toEqual(['"40:active"', undefined]);
  await expect(page.getByRole("heading", { name: "Current body", exact: true })).toBeVisible();
  expect((await cache(page))?.proof).toEqual({ version: 41, activeCount: 1 });
});

test("a startup 304 for Active reconciles a stale pinned review from the cache tail", async ({
  page,
}) => {
  const review = {
    ...task,
    id: "review",
    title: "Last pinned review",
    automation: "review",
    pinnedAt: 1,
  };

  await page.addInitScript(
    (rows) => {
      localStorage.setItem(
        "dolly.sessions.cache.v3",
        JSON.stringify({ rows, version: 41, activeCount: 1 }),
      );
    },
    [task, review],
  );
  const release = Promise.withResolvers<void>();
  await page.route("**/api/sessions?scope=active", async (route) => {
    reads.push(`active:${route.request().headers()["if-none-match"]}`);
    await release.promise;

    return route.fulfill({ status: 304, headers: { ETag: '"41:active"', "X-Dolly-Pinned": "0" } });
  });
  version = 41;
  const nav = page.getByRole("navigation", { name: "Pinned workspaces", exact: true });

  try {
    await page.goto("/feed");
    await expect(nav).toContainText(review.title);
  } finally {
    release.resolve();
  }

  await expect(nav).toHaveCount(0);
  await expect
    .poll(async () => (await cache(page))?.rows.some((row) => row.id === review.id && row.pinnedAt))
    .toBe(false);
  expect((await cache(page))?.proof).toEqual({ version: 41, activeCount: 1 });
  expect(reads).toEqual(['active:"41:active"', "pinned:none"]);
});
