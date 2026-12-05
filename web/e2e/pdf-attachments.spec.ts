import { Buffer } from "node:buffer";
import { expect, test } from "./browser";
import { pdf } from "./pdf";

type Prompt = {
  content: string;
  requestId: string;
  documents?: {
    name: string;
    mimeType: string;
    pages: number;
    text: string;
    truncated?: boolean;
  }[];
};

const report = pdf(["Quarterly revenue grew 42%", "Churn fell to 3%"]);

test("sends attached PDFs themselves from both composers, turns away unreadable ones, and shows sent PDFs as chips", async ({
  page,
}) => {
  const sent: Prompt[] = [];

  await page.routeWebSocket("**/api/sessions/*/events", (socket) => {
    socket.send(
      JSON.stringify({
        entries: [
          {
            id: 1,
            kind: "pi.user",
            model: [
              {
                role: "user",
                content: [
                  { type: "text", text: "What changed this quarter?" },
                  {
                    type: "text",
                    text: '<document name="board-deck.pdf" type="application/pdf" pages="12" ref="r2://documents/pdf/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" />',
                  },
                ],
              },
            ],
          },
        ],
        docs: {},
      }),
    );
  });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth")
      return route.fulfill({
        json: {
          ownerClaimed: true,
          user: { login: "octocat" },
          github: {
            connected: true,
            owner: "octocat",
            appSlug: "dolly-test",
            installUrl: "https://github.com/apps/dolly-test/installations/new",
            settingsUrl: "https://github.com/settings/apps/dolly-test",
            ingress: "https://dolly-ingress.example.workers.dev/hooks/github",
            senders: ["octocat"],
          },
        },
      });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/auth/anthropic") return route.fulfill({ json: { connected: false } });

    if (path === "/api/integrations/github/repositories")
      return route.fulfill({ json: { repositories: [] } });

    if (path === "/api/sessions" && route.request().method() === "GET")
      return route.fulfill({ json: [] });

    if (path === "/api/sessions" && route.request().method() === "POST")
      return route.fulfill({ status: 201, json: { id: "pdfs", model: "gpt-6-luna" } });

    if (path === "/api/sessions/pdfs/messages") {
      sent.push(route.request().postDataJSON());

      return route.fulfill({ status: 202, json: {} });
    }

    return route.fulfill({ json: {} });
  });

  await page.goto("/", { waitUntil: "networkidle" });

  // New session: the PDF itself goes with the task, with the page count pdf.js read.
  const dialog = page.getByRole("dialog", { name: "New session" });
  await dialog.getByLabel("Task", { exact: true }).fill("Summarize the report");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "report.pdf",
    mimeType: "application/pdf",
    buffer: report,
  });
  await expect(dialog.getByText("PDF · 2 pages")).toBeVisible();
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  expect(sent[0].content).toBe("Summarize the report");
  expect(sent[0].documents).toEqual([
    { name: "report.pdf", mimeType: "application/pdf", pages: 2, data: report.toString("base64") },
  ]);

  // The transcript shows a sent PDF as a chip, never its block.
  const bubble = page.locator(".prompt-bubble");
  await expect(bubble).toContainText("What changed this quarter?");
  await expect(bubble.getByText("board-deck.pdf")).toBeVisible();
  await expect(bubble.getByText("PDF · 12 pages")).toBeVisible();
  await expect(page.getByText("r2://documents", { exact: false })).toHaveCount(0);

  // A file pdf.js can't open, and one past the page limit, are turned away with the reason.
  const composer = page.locator("form.composer");
  const picker = composer.locator('input[type="file"]');

  await picker.setInputFiles({
    name: "broken.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("not really a PDF"),
  });
  await expect(page.getByText("broken.pdf could not be read as a PDF.")).toBeVisible();
  await picker.setInputFiles({
    name: "long.pdf",
    mimeType: "application/pdf",
    buffer: pdf(Array.from({ length: 101 }, (_, index) => `Page ${index + 1}`)),
  });
  await expect(page.getByText("long.pdf has 101 pages", { exact: false })).toBeVisible();
  await expect(composer.locator(".document-chip")).toHaveCount(0);

  // A scanned PDF, with no text at all, is fine: the model reads the pages themselves.
  const scan = pdf([""]);

  await picker.setInputFiles({ name: "scan.pdf", mimeType: "application/pdf", buffer: scan });
  await expect(composer.getByText("PDF · 1 page")).toBeVisible();

  // A dropped PDF whose type the platform left empty is still read; with no words, they are the message.
  await composer.evaluate((element, data) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(
      new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], "Dropped.PDF"),
    );
    element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  }, report.toString("base64"));
  await expect(composer.getByText("Dropped.PDF")).toBeVisible();
  await composer.getByRole("button", { name: "Send message" }).click();
  await expect(composer.locator(".document-chip")).toHaveCount(0);

  expect(sent[1].content).toBe("");
  expect(sent[1].documents).toEqual([
    { name: "scan.pdf", mimeType: "application/pdf", pages: 1, data: scan.toString("base64") },
    {
      name: "Dropped.PDF",
      mimeType: "application/pdf",
      pages: 2,
      data: report.toString("base64"),
    },
  ]);
});
