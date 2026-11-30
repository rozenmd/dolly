import { env } from "cloudflare:workers";
import { reset } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type { Message } from "@earendil-works/pi-ai";
import {
  MAX_IMAGE_BYTES,
  omittedImage,
  PromptImage,
  resolveImages,
  storeImages,
} from "../src/images";

beforeEach(reset);

it("stores binary screenshots in private R2 and resolves references without mutating history", async () => {
  const image = { mimeType: "image/png", data: btoa("screenshot bytes") } as const;
  const blocks = await storeImages(env.SCREENSHOTS, [image]);
  const messages = [{ role: "user", timestamp: 1, content: blocks }] as const;
  const [block] = blocks;

  expect(block.data).toMatch(/^r2:\/\/screenshots\/png\/[a-f0-9]{64}$/);
  expect(JSON.stringify(messages)).not.toContain(image.data);
  const object = await env.SCREENSHOTS.get(block.data.slice(5));

  expect(await object?.text()).toBe("screenshot bytes");
  expect(object?.httpMetadata?.contentType).toBe("image/png");
  expect(await resolveImages(env.SCREENSHOTS, messages)).toEqual([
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

  expect(await resolveImages(env.SCREENSHOTS, messages)).toEqual(messages);
});

it("fails closed for invalid or missing R2 references", async () => {
  for (const data of ["r2://other/key", `r2://screenshots/png/${"a".repeat(64)}`]) {
    await expect(
      resolveImages(env.SCREENSHOTS, [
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
    { role: "user", content: stored[3], timestamp: 3 },
  ];

  const before = structuredClone(messages);

  // 650 bytes fit the newest (400) and the next (200); the 300-byte one does not, so it and
  // everything older is left out even though the oldest (100) would still fit.
  const resolved = await resolveImages(env.SCREENSHOTS, messages, { bytes: 650, images: 20 });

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
    [image(3)],
  ]);
  expect(messages).toEqual(before);

  // The count is a budget too.
  const counted = await resolveImages(env.SCREENSHOTS, messages, { bytes: 10_000, images: 1 });

  expect(counted.at(-1)?.content).toEqual([image(3)]);
  expect(counted[1].content).toEqual([
    { type: "text", text: omittedImage(stored[1][0].data) },
    { type: "text", text: omittedImage(stored[2][0].data) },
  ]);
});

it("always hydrates every attachment of the newest prompt, past the budget", async () => {
  const image = (index: number) => ({
    type: "image" as const,
    mimeType: "image/png" as const,
    data: btoa(String(index).repeat(300)),
  });

  const [older, first, second, shot] = await Promise.all(
    [0, 1, 2, 3].map((index) => storeImages(env.SCREENSHOTS, [image(index)])),
  );

  // A fresh prompt with two attachments larger together than the budget: both reach the model.
  const fresh = await resolveImages(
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

  // Later in the run the prompt's attachments use the budget first: a newer tool screenshot only
  // gets what is left, and older images are left out.
  const run = await resolveImages(
    env.SCREENSHOTS,
    [
      { role: "user", content: older, timestamp: 1 },
      { role: "user", content: [...first, ...second], timestamp: 2 },
      {
        role: "toolResult",
        toolCallId: "call",
        toolName: "preview",
        content: shot,
        isError: false,
        timestamp: 3,
      },
    ],
    { bytes: 400, images: 1 },
  );

  expect(run.map((message) => message.content)).toEqual([
    [{ type: "text", text: omittedImage(older[0].data) }],
    [image(1), image(2)],
    [{ type: "text", text: omittedImage(shot[0].data) }],
  ]);

  // With room left after the prompt, the newer screenshot is hydrated too.
  const roomy = await resolveImages(
    env.SCREENSHOTS,
    [
      { role: "user", content: [...first], timestamp: 2 },
      {
        role: "toolResult",
        toolCallId: "call",
        toolName: "preview",
        content: shot,
        isError: false,
        timestamp: 3,
      },
    ],
    { bytes: 650, images: 2 },
  );

  expect(roomy.map((message) => message.content)).toEqual([[image(1)], [image(3)]]);
});

it("accepts the exact decoded size limit but rejects the next byte", () => {
  const image = { mimeType: "image/png", data: btoa("x".repeat(MAX_IMAGE_BYTES)) };

  expect(Schema.is(PromptImage)(image)).toBe(true);
  expect(Schema.is(PromptImage)({ ...image, data: btoa("x".repeat(MAX_IMAGE_BYTES + 1)) })).toBe(
    false,
  );
});
