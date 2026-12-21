import * as Schema from "effect/Schema";
import { type SavedSession } from "../src/lib/api";
import { expect, test, type Page } from "./browser";
import { createInstructionsFixture } from "./instructions-fixtures";

const id = "testconn0001";
const proposedAt = Date.UTC(2026, 4, 18, 14, 30);

const proposal = {
  id: "9c8831f4-c29b-45c0-9f8c-2269bd28ad82",
  kind: "connection",
  name: "public_docs",
  url: "https://tést.example/public/docs/tools",
  host: "xn--tst-bma.example",
  proposedBy: id,
  proposedAt,
} as const;

const row: SavedSession = {
  id,
  model: "gpt-6-sol",
  repository: "octocat/example-docs",
  title: "Review the docs connection",
  updatedAt: proposedAt,
  archived: false,
};

const Request = Schema.Struct({
  proposal: Schema.Union([
    Schema.Struct({ action: Schema.Literal("read"), kind: Schema.Literal("connection") }),
    Schema.Struct({
      action: Schema.Literals(["apply", "dismiss"]),
      kind: Schema.Literal("connection"),
      id: Schema.String,
      text: Schema.String,
    }),
  ]),
});

type Decision = Exclude<(typeof Request.Type)["proposal"], { action: "read" }>;

async function mount(page: Page, { alreadySaved = false, pendingProposal = true } = {}) {
  const files = createInstructionsFixture();
  const decisions: Decision[] = [];
  const reads: { action: "read"; kind: "connection" }[] = [];
  const saved = alreadySaved ? [{ name: proposal.name, url: proposal.url }] : [];
  const outbound: string[] = [];
  let pending: typeof proposal | null = pendingProposal ? proposal : null;

  await page.route(/^https?:\/\/xn--tst-bma\.example(?:[:/]|$)/, async (route) => {
    outbound.push(route.request().url());
    await route.abort();
  });

  await page.route("**/api/**", (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.pathname === `/api/sessions/${id}` && request.method() === "PUT") {
      const { proposal } = Schema.decodeUnknownSync(Request)(request.postDataJSON());

      if (proposal.action === "read") {
        reads.push(proposal);

        return route.fulfill({ json: { proposal: pending } });
      }

      decisions.push(proposal);

      if (pending?.id !== proposal.id || pending.url !== proposal.text)
        return route.fulfill({ status: 409, json: { error: "That proposal has changed." } });
      const { name, url } = pending;
      pending = null;

      if (proposal.action === "dismiss") return route.fulfill({ json: { proposal: null } });

      if (!alreadySaved) saved.push({ name, url });

      return route.fulfill({
        json: {
          proposal: null,
          connection: { name, status: "needs-auth", ...(alreadySaved && { alreadySaved }) },
        },
      });
    }

    if (url.pathname === "/api/sessions")
      return route.fulfill({ json: [{ ...row, ...(pending && { connectionProposal: true }) }] });

    if (url.pathname === "/api/auth")
      return route.fulfill(files.respond(request.method(), url, request.postData()));

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/events", () => {});
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );

  return { decisions, saved, outbound, reads };
}

for (const action of ["apply", "dismiss"] as const) {
  test(`the connection proposal banner lets the owner ${action} the reviewed URL`, async ({
    page,
  }) => {
    const { decisions, saved, outbound } = await mount(page);
    await page.goto(`/session/${id}`);

    const banner = page.getByRole("region", { name: "Connection proposal", exact: true });
    await expect(banner).toBeVisible();
    const fullUrl = banner.getByText(proposal.url, { exact: true });
    const disclosure = banner.getByText("Connection proposal awaiting review", { exact: true });

    if (await disclosure.count()) await disclosure.click();
    await expect(fullUrl).toBeVisible();
    await expect(banner.getByText(proposal.host, { exact: true })).toBeVisible();
    expect(outbound).toEqual([]);
    expect(decisions).toEqual([]);
    expect(saved).toEqual([]);

    await banner.getByRole("button", { name: new RegExp(`^${action}( proposal)?$`, "i") }).click();
    await expect(banner).toHaveCount(0);
    expect(decisions).toEqual([
      { action, kind: "connection", id: proposal.id, text: proposal.url },
    ]);
    expect(saved).toEqual(action === "apply" ? [{ name: proposal.name, url: proposal.url }] : []);
    expect(outbound).toEqual([]);
  });
}

test("the banner confirms that a recovered Apply did not save a second connection", async ({
  page,
}) => {
  const { decisions, saved, outbound } = await mount(page, { alreadySaved: true });
  await page.goto(`/session/${id}`);

  const banner = page.getByRole("region", { name: "Connection proposal", exact: true });
  const disclosure = banner.getByText("Connection proposal awaiting review", { exact: true });

  await expect(banner).toBeVisible();

  if (await disclosure.count()) await disclosure.click();
  await expect(banner.getByText(proposal.url, { exact: true })).toBeVisible();
  await banner.getByRole("button", { name: "Apply proposal", exact: true }).click();

  const confirmation = `${proposal.name} was already saved with this URL.`;
  await expect(page.getByRole("status").filter({ hasText: confirmation })).toBeVisible();
  await expect(banner).toHaveCount(0);
  expect(decisions).toEqual([
    { action: "apply", kind: "connection", id: proposal.id, text: proposal.url },
  ]);
  expect(saved).toEqual([{ name: proposal.name, url: proposal.url }]);
  expect(outbound).toEqual([]);
});

test("an ordinary session does not request a connection proposal without the pending flag", async ({
  page,
}) => {
  const { reads } = await mount(page, { pendingProposal: false });
  await page.goto(`/session/${id}`);
  await expect(page.getByRole("heading", { name: row.title, exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.afterPaint();

  expect(reads).toEqual([]);
  await expect(page.getByRole("region", { name: "Connection proposal", exact: true })).toHaveCount(
    0,
  );
});
