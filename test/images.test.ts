import { env } from "cloudflare:workers";
import { reset } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  MAX_IMAGE_BYTES,
  MissingPromptImage,
  omittedImage,
  PromptImage,
  resolveAttachments,
  storeImages,
} from "../src/images";
import {
  missingDocument,
  omittedDocument,
  parseDocumentBlock,
  storeDocuments,
} from "../src/documents";

beforeEach(reset);

const answer: AssistantMessage = {
  role: "assistant",
  content: [{ type: "text", text: "Seen" }],
  api: "anthropic-messages",
  provider: "anthropic",
  model: "fixture",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 3,
};

it("stores binary screenshots in private R2 and resolves references without mutating history", async () => {
  const image = {
    mimeType: "image/png",
    data: btoa("screenshot bytes"),
    name: "shot.png",
  } as const;

  const blocks = await storeImages(env.SCREENSHOTS, [image]);
  const messages = [{ role: "user", timestamp: 1, content: blocks }] as const;
  const [block] = blocks;

  expect(block.data).toMatch(/^r2:\/\/screenshots\/png\/[a-f0-9]{64}$/);
  expect(block.name).toBe("shot.png");
  expect(JSON.stringify(messages)).not.toContain(image.data);
  const object = await env.SCREENSHOTS.get(block.data.slice(5));

  expect(await object?.text()).toBe("screenshot bytes");
  expect(object?.httpMetadata?.contentType).toBe("image/png");
  expect(await resolveAttachments(env.SCREENSHOTS, messages)).toEqual([
    { role: "user", timestamp: 1, content: [{ type: "image", ...image }] },
  ]);
  expect(messages[0].content[0].data).toBe(block.data);
  expect(await storeImages(env.SCREENSHOTS, [image])).toEqual(blocks);
  expect((await env.SCREENSHOTS.list()).objects).toHaveLength(1);
});

it("leaves text-only and legacy inline-image prompts unchanged", async () => {
  const messages: Message[] = [
    { role: "user", content: "hello", timestamp: 1 },
    {
      role: "user",
      content: [{ type: "image", mimeType: "image/png", data: "eA==" }],
      timestamp: 2,
    },
  ];

  expect(await resolveAttachments(env.SCREENSHOTS, messages)).toEqual(messages);
});

it("fails closed for invalid or missing R2 references", async () => {
  for (const data of ["r2://other/key", `r2://screenshots/png/${"a".repeat(64)}`]) {
    await expect(
      resolveAttachments(env.SCREENSHOTS, [
        {
          role: "user",
          content: [{ type: "image", mimeType: "image/png", data }],
          timestamp: 1,
        },
      ]),
    ).rejects.toThrow(/screenshot|Screenshot/);
  }
});

it("hydrates only the newest images within the budget and names the older ones", async () => {
  const sizes = [100, 300, 200, 400];

  const stored = await Promise.all(
    sizes.map((size, index) =>
      storeImages(env.SCREENSHOTS, [
        { mimeType: "image/png", data: btoa(String(index).repeat(size)) },
      ]),
    ),
  );

  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "first" }, ...stored[0]], timestamp: 1 },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "preview",
      content: [...stored[1], ...stored[2]],
      isError: false,
      timestamp: 2,
    },
    answer,
    { role: "user", content: stored[3], timestamp: 4 },
  ];

  const before = structuredClone(messages);

  const resolved = await resolveAttachments(env.SCREENSHOTS, messages, { bytes: 650, images: 20 });

  const image = (index: number) => ({
    type: "image",
    mimeType: "image/png",
    data: btoa(String(index).repeat(sizes[index])),
  });

  expect(resolved.map((message) => message.content)).toEqual([
    [
      { type: "text", text: "first" },
      { type: "text", text: omittedImage(stored[0][0].data) },
    ],
    [{ type: "text", text: omittedImage(stored[1][0].data) }, image(2)],
    answer.content,
    [image(3)],
  ]);
  expect(messages).toEqual(before);

  const counted = await resolveAttachments(env.SCREENSHOTS, messages, { bytes: 10_000, images: 1 });

  expect(counted.at(-1)?.content).toEqual([image(3)]);
  expect(counted[1].content).toEqual([
    { type: "text", text: omittedImage(stored[1][0].data) },
    { type: "text", text: omittedImage(stored[2][0].data) },
  ]);
});

it("always hydrates unanswered user and tool-result images, past the budget", async () => {
  const image = (index: number) => ({
    type: "image" as const,
    mimeType: "image/png" as const,
    data: btoa(String(index).repeat(300)),
  });

  const [older, first, second, shot] = await Promise.all(
    [0, 1, 2, 3].map((index) => storeImages(env.SCREENSHOTS, [image(index)])),
  );

  const fresh = await resolveAttachments(
    env.SCREENSHOTS,
    [
      {
        role: "user",
        content: [{ type: "text", text: "compare" }, ...first, ...second],
        timestamp: 1,
      },
    ],
    { bytes: 400, images: 1 },
  );

  expect(fresh[0].content).toEqual([{ type: "text", text: "compare" }, image(1), image(2)]);

  const run = await resolveAttachments(
    env.SCREENSHOTS,
    [
      { role: "user", content: older, timestamp: 1 },
      answer,
      { role: "user", content: [...first, ...second], timestamp: 4 },
      {
        role: "toolResult",
        toolCallId: "call",
        toolName: "preview",
        content: shot,
        isError: false,
        timestamp: 5,
      },
    ],
    { bytes: 400, images: 1 },
  );

  expect(run.map((message) => message.content)).toEqual([
    [{ type: "text", text: omittedImage(older[0].data) }],
    answer.content,
    [image(1), image(2)],
    [image(3)],
  ]);
});

it("only replaces a missing tool screenshot after an assistant has responded to it", async () => {
  const [shot] = await storeImages(env.SCREENSHOTS, [
    { mimeType: "image/png", data: btoa("tool screenshot") },
  ]);

  const tool: ToolResultMessage = {
    role: "toolResult",
    toolCallId: "call",
    toolName: "preview",
    content: [shot],
    isError: false,
    timestamp: 2,
  };

  await env.SCREENSHOTS.delete(shot.data.slice(5));
  await expect(resolveAttachments(env.SCREENSHOTS, [tool])).rejects.toBeInstanceOf(
    MissingPromptImage,
  );
  const prompt: Message = { role: "user", content: "Continue", timestamp: 4 };

  expect(await resolveAttachments(env.SCREENSHOTS, [tool, answer, prompt])).toEqual([
    {
      ...tool,
      content: [
        {
          type: "text",
          text: "[Dolly: an image attached earlier in this conversation is no longer available.]",
        },
      ],
    },
    answer,
    prompt,
  ]);
  expect(tool.content).toEqual([shot]);
});

it("accepts the exact decoded size limit but rejects the next byte", () => {
  const image = { mimeType: "image/png", data: btoa("x".repeat(MAX_IMAGE_BYTES)) };

  expect(Schema.is(PromptImage)(image)).toBe(true);
  expect(Schema.is(PromptImage)({ ...image, data: btoa("x".repeat(MAX_IMAGE_BYTES + 1)) })).toBe(
    false,
  );
});

it("budgets PDFs with screenshots by bytes and pages, keeps the prompt's, and leaves them as blocks", async () => {
  const pdf = (text: string, pages: number) => ({
    name: `${text}.pdf`,
    mimeType: "application/pdf" as const,
    pages,
    data: btoa(`%PDF-${text.repeat(100)}`),
  });

  const [old] = await storeDocuments(env.SCREENSHOTS, [pdf("old", 60)]);
  const [shot] = await storeImages(env.SCREENSHOTS, [{ mimeType: "image/png", data: btoa("s") }]);
  const [recent] = await storeDocuments(env.SCREENSHOTS, [pdf("recent", 30)]);
  const [prompt] = await storeDocuments(env.SCREENSHOTS, [pdf("prompt", 50)]);

  const messages: Message[] = [
    { role: "user", content: [old], timestamp: 1 },
    { role: "user", content: [shot, recent], timestamp: 2 },
    answer,
    { role: "user", content: [{ type: "text", text: "Compare" }, prompt], timestamp: 4 },
  ];

  const paged = await resolveAttachments(env.SCREENSHOTS, messages);

  expect(paged.map((message) => message.content)).toEqual([
    [{ type: "text", text: omittedDocument("old.pdf") }],
    [{ type: "image", mimeType: "image/png", data: btoa("s") }, recent],
    answer.content,
    [{ type: "text", text: "Compare" }, prompt],
  ]);

  const sized = await resolveAttachments(env.SCREENSHOTS, messages, { total: 10 });

  expect(sized.map((message) => message.content)).toEqual([
    [{ type: "text", text: omittedDocument("old.pdf") }],
    [
      { type: "text", text: omittedImage(shot.data) },
      { type: "text", text: omittedDocument("recent.pdf") },
    ],
    answer.content,
    [{ type: "text", text: "Compare" }, prompt],
  ]);

  await env.SCREENSHOTS.delete(parseDocumentBlock(recent.text)!.reference.slice(5));

  expect((await resolveAttachments(env.SCREENSHOTS, messages))[1].content[1]).toEqual({
    type: "text",
    text: missingDocument("recent.pdf"),
  });
});
