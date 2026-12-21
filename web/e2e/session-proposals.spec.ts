import * as Schema from "effect/Schema";
import { expect, test, type Page } from "./browser";
import {
  createInstructionsFixture,
  instructionSessions,
  leaderHistory,
  leaderPath,
  leaderScope,
} from "./instructions-fixtures";
import { capturing, reveal, shot } from "./screens";
import { SavedSession } from "../src/lib/api";
import { ProposalPreview } from "../../src/session-contracts";

const id = instructionSessions.leader;
const chief = instructionSessions.chief;
const sessionPath = `/session/${id}`;
const scopeBefore = "Coordinate the release";
const agentsBefore = leaderHistory.AGENTS[0]!.text;
const agentsAfter = `${agentsBefore}\n\n- Record feedback before sharing results.`;
const proposedAt = Date.UTC(2026, 4, 18, 14, 30);

const scope = {
  id: "initial-scope",
  kind: "scope",
  text: "Coordinate the public docs release",
  current: scopeBefore,
  mode: "replace",
  proposedBy: chief,
  proposedAt,
} as const;

const instructions = {
  id: "initial-agents",
  kind: "instructions",
  text: agentsAfter,
  current: agentsBefore,
  mode: "append",
  proposedBy: chief,
  proposedAt,
} as const;

const Kind = Schema.Literals(["scope", "instructions"]);

const Request = Schema.Struct({
  proposal: Schema.Union([
    Schema.Struct({ action: Schema.Literal("read"), kind: Schema.Literal("connection") }),
    Schema.Struct({ action: Schema.Literal("read"), kind: Kind }),
    Schema.Struct({
      action: Schema.Literals(["apply", "dismiss"]),
      kind: Kind,
      id: Schema.String,
      text: Schema.String,
    }),
  ]),
});

async function mount(page: Page) {
  const files = createInstructionsFixture();
  const calls: (typeof Request.Type)["proposal"][] = [];

  const held: Record<typeof Kind.Type, typeof ProposalPreview.Type | null> = {
    scope,
    instructions,
  };

  let scopeDescription = scopeBefore;
  let scopeChange: { previous: string; updatedAt: number; updatedBy: string } | undefined;

  await page.route("**/api/**", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const target = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname)?.[1];

    if (target && request.method() === "PUT") {
      const { proposal } = Schema.decodeUnknownSync(Request)(request.postDataJSON());

      if (proposal.kind === "connection") return route.fulfill({ json: { proposal: null } });

      const existing = target === id ? held[proposal.kind] : null;

      calls.push(proposal);

      if (proposal.action === "read") return route.fulfill({ json: { proposal: existing } });

      if (existing?.id !== proposal.id || existing.text !== proposal.text)
        return route.fulfill({ status: 409, json: { error: "That proposal has changed." } });
      held[proposal.kind] = null;

      if (proposal.action === "dismiss") return route.fulfill({ json: { proposal: null } });

      if (proposal.kind === "instructions") {
        files.append(leaderScope, "AGENTS", proposal.text, "Approved a chief proposal");

        return route.fulfill({ json: { proposal: null } });
      }

      scopeChange = { previous: scopeDescription, updatedAt: proposedAt, updatedBy: chief };
      scopeDescription = proposal.text;

      return route.fulfill({ json: { proposal: null, scopeDescription, scopeChange } });
    }

    if (url.pathname === "/api/sessions") {
      const rows = Schema.decodeUnknownSync(Schema.Array(SavedSession))(
        files.respond(request.method(), url).json,
      );

      return route.fulfill({
        json: rows.map((row) => (row.id === id ? { ...row, scopeDescription, scopeChange } : row)),
      });
    }

    if (url.pathname === "/api/auth" || /^\/api\/instructions(?:\/|$)/.test(url.pathname))
      return route.fulfill(files.respond(request.method(), url, request.postData()));

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/events", () => {});
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );

  return { calls, held };
}

test("the scope editor applies only the proposal the owner reviewed", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { calls, held } = await mount(page);

  await page.goto(sessionPath);
  await expect(page.getByRole("region", { name: "Scope proposal", exact: true })).toBeVisible();
  await shot(page, "chief-proposals-desktop-banner");
  await page.getByRole("button", { name: "Edit orchestrator scope", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "Orchestrator scope" });
  const editor = dialog.getByRole("textbox", { name: "Scope description" });
  const apply = dialog.getByRole("button", { name: "Apply proposal", exact: true });
  const diff = dialog.getByRole("region", { name: "Line diff", exact: true });

  await expect(diff).toContainText(scopeBefore);
  await expect(diff).toContainText(scope.text);
  await shot(page, "chief-proposals-desktop-scope");

  const next = { ...scope, id: "next-scope", text: "Coordinate the SDK examples" };
  held.scope = next;

  await apply.click();
  await expect(dialog.getByRole("alert")).toHaveText("That proposal has changed.");
  await expect(apply).toBeDisabled();
  await expect(editor).toHaveValue(scopeBefore);
  await dialog.getByRole("button", { name: "Refresh proposal", exact: true }).click();
  await expect(page.locator("[aria-label='Scope proposal'] details:not([open])")).toHaveCount(1);
  await dialog.getByText("Scope proposal awaiting review", { exact: true }).click();
  await expect(diff).toContainText(next.text);
  await apply.click();
  await expect(editor).toHaveValue(next.text);
  await expect(dialog.getByRole("button", { name: "Restore previous scope" })).toBeVisible();
  expect(calls.filter((request) => request.action === "apply")).toEqual([
    { action: "apply", kind: "scope", id: scope.id, text: scope.text },
    { action: "apply", kind: "scope", id: next.id, text: next.text },
  ]);
});

test("the AGENTS editor applies the appended document and reloads the file", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { calls } = await mount(page);

  await page.goto(leaderPath);
  const editor = page.getByRole("textbox", { name: "AGENTS.md", exact: true });
  const proposal = page.getByRole("region", { name: "AGENTS.md proposal", exact: true });

  await expect(editor).toHaveValue(agentsBefore);
  await expect(proposal.getByRole("table", { name: "Unified diff", exact: true })).toContainText(
    "Record feedback before sharing results.",
  );
  await reveal(page, ".session-proposal");

  if (capturing)
    await page
      .locator(".session-proposal-diff")
      .evaluate((diff) => (diff.scrollTop = diff.scrollHeight));
  await shot(page, "chief-proposals-phone-agents");
  await proposal.getByRole("button", { name: "Apply proposal", exact: true }).click();
  await expect(editor).toHaveValue(agentsAfter);
  await expect(proposal).toHaveCount(0);
  expect(calls).toContainEqual({
    action: "apply",
    kind: "instructions",
    id: instructions.id,
    text: agentsAfter,
  });
});

test("dismissing from the session banner leaves the scope unchanged", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { calls } = await mount(page);

  await page.goto(sessionPath);
  const proposal = page.getByRole("region", { name: "Scope proposal", exact: true });

  await proposal.getByText("Scope proposal awaiting review", { exact: true }).click();
  await expect(proposal.getByRole("table", { name: "Unified diff", exact: true })).toBeVisible();
  await shot(page, "chief-proposals-phone-banner");
  await proposal.getByRole("button", { name: "Dismiss proposal", exact: true }).click();
  await expect(proposal).toHaveCount(0);
  expect(calls).toContainEqual({
    action: "dismiss",
    kind: "scope",
    id: scope.id,
    text: scope.text,
  });
  await page.getByRole("button", { name: "Edit orchestrator scope", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Scope description" })).toHaveValue(scopeBefore);
});

test("a refreshed replacement stays closed and cannot be applied while its diff loads", async ({
  page,
}) => {
  const { calls, held } = await mount(page);
  const diffAsset = Promise.withResolvers<void>();

  await page.route(/\/assets\/libesm-[\w-]+\.js$/, async () => {
    await diffAsset.promise;
  });

  try {
    await page.goto(sessionPath);
    await page.getByRole("button", { name: "Edit orchestrator scope", exact: true }).click();

    const dialog = page.getByRole("dialog", { name: "Orchestrator scope" });
    const details = page.locator("[aria-label='Scope proposal'] details");
    const apply = dialog.getByRole("button", { name: "Apply proposal", exact: true });
    const next = { ...scope, id: "refreshed-scope", text: "Coordinate the training examples" };

    await expect(dialog.getByRole("status")).toHaveText("Calculating line diff…");
    held.scope = next;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("[aria-label='Scope proposal'] details:not([open])")).toHaveCount(1);
    expect(calls.filter((request) => request.action === "apply")).toEqual([]);
    await dialog.getByText("Scope proposal awaiting review", { exact: true }).click();
    await expect(dialog.getByRole("status")).toHaveText("Calculating line diff…");
    await expect(apply).toBeDisabled();
    await page.locator("[aria-label='Scope proposal'] .primary-button").evaluate((button) => {
      if (button instanceof HTMLButtonElement) button.click();
    });
    expect(calls.filter((request) => request.action === "apply")).toEqual([]);
    await shot(page, "chief-proposals-replacement-loading");
    diffAsset.resolve();
    await expect(dialog.getByRole("region", { name: "Line diff" })).toContainText(next.text);
    await apply.click();
    await expect(details).toHaveCount(0);
    expect(calls.filter((request) => request.action === "apply")).toEqual([
      { action: "apply", kind: "scope", id: next.id, text: next.text },
    ]);
  } finally {
    diffAsset.resolve();
  }
});
