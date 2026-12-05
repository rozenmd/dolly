import { Buffer } from "node:buffer";
import { expect, test } from "./browser";

type Prompt = {
  content: string;
  requestId: string;
  files?: { name: string; data: string }[];
};

const csv = Buffer.from("region,revenue\nemea,42\napac,17\n");

const note = [
  "<attached-files>",
  "The owner attached 2 files, saved in the sandbox. Read them with your file tools if relevant:",
  "- usage.csv (18432 bytes): /workspace/attachments/1111111111111111/usage.csv",
  "- server-logs.tar.gz (2621440 bytes): /workspace/attachments/2222222222222222/server-logs.tar.gz",
  "</attached-files>",
].join("\n");

test("attaches files of any type by picker and drop, turns away oversized ones, and shows sent files as chips", async ({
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
                  { type: "text", text: "Why did usage drop?" },
                  { type: "text", text: note },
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
      return route.fulfill({ status: 201, json: { id: "files", model: "gpt-6-luna" } });

    if (path === "/api/sessions/files/messages") {
      sent.push(route.request().postDataJSON());

      return route.fulfill({ status: 202, json: {} });
    }

    return route.fulfill({ json: {} });
  });

  await page.goto("/", { waitUntil: "networkidle" });

  // New session: a CSV goes with the task as a file, not an image or PDF.
  const dialog = page.getByRole("dialog", { name: "New session" });
  await dialog.getByLabel("Task", { exact: true }).fill("Chart this");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "usage.csv",
    mimeType: "text/csv",
    buffer: csv,
  });
  await expect(dialog.locator(".file-chip")).toContainText("usage.csv");
  await expect(dialog.getByText("CSV · 31 bytes")).toBeVisible();
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  expect(sent[0].content).toBe("Chart this");
  expect(sent[0].files).toEqual([{ name: "usage.csv", data: csv.toString("base64") }]);

  // The transcript shows sent files as chips from the prompt's note, never the note itself.
  const bubble = page.locator(".prompt-bubble");
  await expect(bubble).toContainText("Why did usage drop?");
  await expect(bubble.getByRole("list", { name: "Attached files" })).toBeVisible();
  await expect(bubble.getByText("usage.csv")).toBeVisible();
  await expect(bubble.getByText("CSV · 18 KB")).toBeVisible();
  await expect(bubble.getByText("server-logs.tar.gz")).toBeVisible();
  await expect(bubble.getByText("GZ · 2.5 MB")).toBeVisible();
  await expect(page.getByText("attached-files", { exact: false })).toHaveCount(0);
  await expect(page.getByText("/workspace/attachments", { exact: false })).toHaveCount(0);

  const composer = page.locator("form.composer");
  const picker = composer.locator('input[type="file"]');

  // The picker offers every type.
  expect(await picker.evaluate((element) => element.getAttribute("accept"))).toBeNull();

  // A file past the limit is turned away with the reason, and nothing is attached.
  await picker.setInputFiles({
    name: "huge.bin",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(20 * 1024 * 1024 + 1),
  });
  await expect(page.getByText("huge.bin is too large: files can be at most 20 MB.")).toBeVisible();
  await expect(composer.locator(".file-chip")).toHaveCount(0);

  // A dropped file of an unknown type is accepted; with no words, it is the message.
  await composer.evaluate((element) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([new Uint8Array([0, 1, 2, 255])], "capture.pcap"));
    element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  });
  await expect(composer.getByText("capture.pcap")).toBeVisible();
  await expect(composer.getByText("PCAP · 4 bytes")).toBeVisible();
  await composer.getByRole("button", { name: "Send message" }).click();
  await expect(composer.locator(".file-chip")).toHaveCount(0);

  expect(sent[1].content).toBe("");
  expect(sent[1].files).toEqual([
    { name: "capture.pcap", data: Buffer.from([0, 1, 2, 255]).toString("base64") },
  ]);
});
