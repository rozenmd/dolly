import { expect, test } from "./browser";
import { japanesePdf, pdf } from "./pdf";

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

test("extracts attached PDFs' text in both composers and shows sent PDFs as chips", async ({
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
                    text: '<document name="board-deck.pdf" type="application/pdf" pages="12">\n[Page 1]\nThe whole deck body\n</document>',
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

    if (path === "/api/sessions")
      return route.fulfill({ status: 201, json: { id: "pdfs", model: "gpt-6-luna" } });

    if (path === "/api/sessions/pdfs/messages") {
      sent.push(route.request().postDataJSON());

      return route.fulfill({ status: 202, json: {} });
    }

    return route.fulfill({ json: {} });
  });

  await page.goto("/", { waitUntil: "networkidle" });

  // New session: the PDF's text, page by page, goes with the task; the file itself does not.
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
  expect(sent[0].documents).toHaveLength(1);
  expect(sent[0].documents?.[0]).toMatchObject({
    name: "report.pdf",
    mimeType: "application/pdf",
    pages: 2,
  });
  expect(sent[0].documents?.[0].truncated).toBeUndefined();
  expect(sent[0].documents?.[0].text).toMatch(
    /^\[Page 1\]\nQuarterly revenue grew 42%\n\n\[Page 2\]\nChurn fell to 3%$/,
  );
  expect(JSON.stringify(sent[0])).not.toContain(report.toString("base64").slice(0, 40));

  // The transcript shows a sent PDF as a chip, never its text.
  const bubble = page.locator(".prompt-bubble");
  await expect(bubble).toContainText("What changed this quarter?");
  await expect(bubble.getByText("board-deck.pdf")).toBeVisible();
  await expect(bubble.getByText("PDF · 12 pages")).toBeVisible();
  await expect(page.getByText("The whole deck body")).toHaveCount(0);

  // A scanned PDF has no text to send; the owner is told why.
  const composer = page.locator("form.composer");
  await composer.locator('input[type="file"]').setInputFiles({
    name: "scan.pdf",
    mimeType: "application/pdf",
    buffer: pdf([""]),
  });
  await expect(page.getByText("scan.pdf has no selectable text", { exact: false })).toBeVisible();
  await expect(composer.locator(".document-chip")).toHaveCount(0);

  // Text in a font using one of Adobe's predefined CMaps (common in Japanese PDFs) needs the
  // CMaps the app serves; without them pdf.js reads nothing and the PDF looks scanned.
  await composer.locator('input[type="file"]').setInputFiles({
    name: "japanese.pdf",
    mimeType: "application/pdf",
    buffer: japanesePdf("日本語の報告書"),
  });
  await expect(composer.getByText("japanese.pdf")).toBeVisible();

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
  expect(sent[1].documents?.map(({ name, pages }) => ({ name, pages }))).toEqual([
    { name: "japanese.pdf", pages: 1 },
    { name: "Dropped.PDF", pages: 2 },
  ]);
  expect(sent[1].documents?.[0].text).toBe("[Page 1]\n日本語の報告書");
  expect(sent[1].documents?.[1].text).toContain("Churn fell to 3%");
});
