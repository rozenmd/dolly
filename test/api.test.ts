import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { headers, signIn } from "./session";
import { MAX_ATTACHMENT_BYTES, MAX_DOCUMENT_PAGES, MAX_DOCUMENTS } from "../src/documents";
import { MAX_IMAGE_BYTES, MAX_PROMPT_BYTES } from "../src/images";
import { env } from "cloudflare:workers";

beforeEach(signIn);

/** The session-objects setting's body: deliberately loose, so the test can send a bad shape. */
type SessionObjectsBody = {
  enabled: boolean | string;
  parents?: unknown;
  /** A misspelt `parents`: refused, not stripped into an unrestricted setting. */
  parent?: unknown;
  /** Any other unknown field: refused for the same reason. */
  extra?: unknown;
};

describe("Hono Worker in workerd", () => {
  it("serves health without credentials and never caches responses", async () => {
    const response = await SELF.fetch("https://worker/api/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true });
  });
  it("rejects unauthenticated access to every protected operation", async () => {
    for (const [path, method] of [
      ["auth/chatgpt", "GET"],
      ["auth/chatgpt", "POST"],
      ["auth/chatgpt", "PUT"],
      ["auth/chatgpt", "DELETE"],
      ["settings/model", "GET"],
      ["settings/model", "PUT"],
      ["settings/session-objects", "GET"],
      ["settings/session-objects", "PUT"],
      ["sessions", "POST"],
      ["sessions", "GET"],
      ["sessions/missing", "PUT"],
      ["sessions/missing", "GET"],
      ["sessions/missing/title", "PUT"],
      ["sessions/missing/events", "GET"],
      ["events", "GET"],
      ["sessions/missing/messages", "POST"],
      ["sessions/missing/abort", "POST"],
      ["sessions/missing/queue/1/steer", "POST"],
      ["sessions/missing/queue/1/interrupt", "POST"],
      ["sessions/missing/queue/1/edit", "POST"],
      ["sessions/missing/queue/1", "DELETE"],
      ["sessions/missing/queue", "PUT"],
      ["sessions/missing/children", "GET"],
      ["sessions/missing/children", "POST"],
      ["sessions/missing/children/child/messages", "POST"],
      ["sessions/missing/tasks/task", "GET"],
      [`screenshots/png/${"a".repeat(64)}`, "GET"],
    ]) {
      expect((await SELF.fetch(`https://worker/api/${path}`, { method })).status).toBe(401);
    }
  });
  it("serves screenshot bytes only behind owner authentication and never caches them", async () => {
    const hash = "a".repeat(64);
    await env.SCREENSHOTS.put(`screenshots/png/${hash}`, "private image");
    const url = `https://worker/api/screenshots/png/${hash}`;
    expect((await SELF.fetch(url)).status).toBe(401);
    const response = await SELF.fetch(url, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await response.text()).toBe("private image");
    expect(
      (await SELF.fetch(`https://worker/api/screenshots/svg/${hash}`, { headers })).status,
    ).toBe(404);
    expect(
      (await SELF.fetch("https://worker/api/screenshots/png/invalid", { headers })).status,
    ).toBe(404);
    expect(
      (await SELF.fetch(`https://worker/api/screenshots/png/${"b".repeat(64)}`, { headers }))
        .status,
    ).toBe(404);
  });
  it("requires a subscription before creating a session", async () => {
    const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "gpt-6-luna can't run: Connect ChatGPT first. Set a fallback model in Settings > Models, or choose another model.",
    });
  });
  it("validates queue IDs and rejects unknown sessions", async () => {
    const routes = [
      ["steer", "POST"],
      ["interrupt", "POST"],
      ["edit", "POST"],
      ["", "DELETE"],
    ] as const;

    for (const [action, method] of routes) {
      const url = (id: string) =>
        `https://worker/api/sessions/missing/queue/${id}${action ? `/${action}` : ""}`;

      for (const id of ["0", "-1", "1.5", "NaN", "9007199254740992"])
        expect((await SELF.fetch(url(id), { method, headers })).status).toBe(400);

      expect((await SELF.fetch(url("1"), { method, headers })).status).toBe(404);
    }

    const reorder = (body: string) =>
      SELF.fetch("https://worker/api/sessions/missing/queue", { method: "PUT", headers, body });

    expect((await reorder(JSON.stringify({ order: [0] }))).status).toBe(400);
    expect((await reorder("not json")).status).toBe(400);
    expect((await reorder(JSON.stringify({ order: [1, 2] }))).status).toBe(404);
  });
  it("round-trips the session-objects setting and refuses it without the owner's session", async () => {
    const url = "https://worker/api/settings/session-objects";
    const get = () => SELF.fetch(url, { headers });

    const put = (body: SessionObjectsBody) =>
      SELF.fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });

    // Both methods need the signed-in owner, and an unsigned request changes nothing.
    expect((await SELF.fetch(url)).status).toBe(401);
    expect(
      (await SELF.fetch(url, { method: "PUT", body: JSON.stringify({ enabled: true }) })).status,
    ).toBe(401);
    expect(await (await get()).json()).toEqual({ enabled: false });

    // Spawning workers in their own session objects is off until the owner turns it on.
    expect((await put({ enabled: true })).status).toBe(200);
    expect(await (await put({ enabled: true })).json()).toEqual({ enabled: true });
    expect(await (await get()).json()).toEqual({ enabled: true });

    // An allowlist round-trips as stored, and omitting it again lifts the limit.
    const urlId = "8c8f2f0a-3c1b-4a5e-9f0d-2d4a6b7c8e9f";
    const conversationId = "42";

    expect((await put({ enabled: true, parents: [urlId, conversationId] })).status).toBe(200);
    expect(await (await get()).json()).toEqual({
      enabled: true,
      parents: [urlId, conversationId],
    });
    expect(await (await put({ enabled: true })).json()).toEqual({ enabled: true });
    expect(await (await get()).json()).toEqual({ enabled: true });

    // An upper-case UUID is accepted and stored in the lower-case form its alias has.
    expect(await (await put({ enabled: true, parents: [urlId.toUpperCase()] })).json()).toEqual({
      enabled: true,
      parents: [urlId],
    });

    // A new-style session id is a lower-case alphanumeric NanoID (never all digits): 12 characters
    // for a session in `owner`, 16 for one in its own object (session-id.ts). The list names
    // sessions, so either shape is a session id here.
    expect(await (await put({ enabled: true, parents: ["abc123def456"] })).json()).toEqual({
      enabled: true,
      parents: ["abc123def456"],
    });
    expect(await (await put({ enabled: true, parents: ["abcdefghij123456"] })).json()).toEqual({
      enabled: true,
      parents: ["abcdefghij123456"],
    });

    // An empty list is stored as one: it means no spawn goes remote, not "every spawn".
    expect(await (await put({ enabled: true, parents: [] })).json()).toEqual({
      enabled: true,
      parents: [],
    });

    // Entries are trimmed on the way in; this list is the one later refusals must leave alone.
    expect((await put({ enabled: true, parents: [`  ${urlId}  `] })).status).toBe(200);
    expect(await (await get()).json()).toEqual({ enabled: true, parents: [urlId] });

    // Only a boolean and an array of at most 20 session ids (a URL id or a decimal id) is a
    // setting: no empty, blank or non-id entry, and no unknown key.
    expect((await put({ enabled: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, parents: urlId })).status).toBe(400);
    expect((await put({ enabled: true, parents: [urlId, 3] })).status).toBe(400);
    expect((await put({ enabled: true, parents: [""] })).status).toBe(400);
    expect((await put({ enabled: true, parents: ["   "] })).status).toBe(400);
    expect((await put({ enabled: true, parents: ["not-a-session"] })).status).toBe(400);
    // A decimal id with a leading zero is not the string its alias comparison would see.
    expect((await put({ enabled: true, parents: ["042"] })).status).toBe(400);
    // Twelve digits with a leading zero are neither a canonical decimal id nor a NanoID.
    expect((await put({ enabled: true, parents: ["012345678901"] })).status).toBe(400);
    expect(
      (
        await put({
          enabled: true,
          parents: Array.from({ length: 21 }, (_, index) => String(index + 1)),
        })
      ).status,
    ).toBe(400);
    // A misspelt key is a typo, not an absent list: it must not be stripped into `{enabled:true}`,
    // which would send every new spawn to its own object.
    expect((await put({ enabled: true, parent: [urlId] })).status).toBe(400);
    expect((await put({ enabled: true, extra: true })).status).toBe(400);
    // Refused bodies change nothing: the list stored above is still there.
    expect(await (await get()).json()).toEqual({ enabled: true, parents: [urlId] });

    // ... and it can be turned off again; recorded homes stay routed (session-home.test.ts).
    expect(await (await put({ enabled: false })).json()).toEqual({ enabled: false });
    expect(await (await get()).json()).toEqual({ enabled: false });
  });
  it("checks the sidebar feed's WebSocket upgrade and origin", async () => {
    const url = "https://worker/api/events";
    expect((await SELF.fetch(url, { headers })).status).toBe(426);
    expect(
      (
        await SELF.fetch(url, {
          headers: { ...headers, Upgrade: "websocket", Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
  });
  it("checks WebSocket upgrades, origins and missing sessions", async () => {
    const url = "https://worker/api/sessions/missing/events";
    expect((await SELF.fetch(url, { headers })).status).toBe(426);
    expect(
      (
        await SELF.fetch(url, {
          headers: { ...headers, Upgrade: "websocket", Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await SELF.fetch(url, {
          headers: { ...headers, Upgrade: "websocket", Origin: "https://worker" },
        })
      ).status,
    ).toBe(404);
  });
  it("rejects malformed session requests and unknown models before creating a session", async () => {
    for (const body of [
      "not json",
      "null",
      "[]",
      JSON.stringify({ model: 42 }),
      JSON.stringify({ model: null }),
      JSON.stringify({ model: "" }),
      JSON.stringify({ model: "not-a-model" }),
    ]) {
      const response = await SELF.fetch("https://worker/api/sessions", {
        method: "POST",
        headers,
        body,
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Expected an optional model from the OpenAI or Anthropic catalog",
      });
    }
  });
  it("validates messages and returns 404 for unknown sessions", async () => {
    for (const body of [
      "not json",
      JSON.stringify({ content: "" }),
      JSON.stringify({ content: "hello", requestId: "bad" }),
    ]) {
      expect(
        (
          await SELF.fetch("https://worker/api/sessions/missing/messages", {
            method: "POST",
            headers,
            body,
          })
        ).status,
      ).toBe(400);
    }

    expect((await SELF.fetch("https://worker/api/sessions/missing", { headers })).status).toBe(404);
    expect(
      (
        await SELF.fetch("https://worker/api/sessions/missing/messages", {
          method: "POST",
          headers,
          body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
        })
      ).status,
    ).toBe(404);
  });
  it("bounds request bodies", async () => {
    expect(
      (
        await SELF.fetch("https://worker/api/sessions/missing/messages", {
          method: "POST",
          headers,
          body: "x".repeat(MAX_PROMPT_BYTES + 1),
        })
      ).status,
    ).toBe(413);
  });
  it("admits the largest prompt the composer allows: 20 MB of screenshots and PDFs together", async () => {
    const image = { mimeType: "image/png", data: btoa("x".repeat(MAX_IMAGE_BYTES)) };
    const pdfBytes = (MAX_ATTACHMENT_BYTES - 2 * MAX_IMAGE_BYTES) / MAX_DOCUMENTS;

    const document = {
      // Six bytes each once JSON escapes them, the most any character takes.
      name: "\u0001".repeat(255),
      mimeType: "application/pdf",
      pages: MAX_DOCUMENT_PAGES / MAX_DOCUMENTS,
      data: btoa(`%PDF-${"x".repeat(pdfBytes - 5)}`),
    };

    const response = await SELF.fetch("https://worker/api/sessions/missing/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        content: "\u0001".repeat(32_768),
        requestId: crypto.randomUUID(),
        images: [image, image],
        documents: Array.from({ length: MAX_DOCUMENTS }, () => document),
      }),
    });

    // Past the size limit and validation: only the session is missing.
    expect(response.status).toBe(404);
  });
  it("retains the 64 KiB limit on other API routes", async () => {
    const response = await SELF.fetch("https://worker/api/sessions", {
      method: "POST",
      headers,
      body: "x".repeat(65_537),
    });

    expect(response.status).toBe(413);
  });
  it("accepts screenshots above 64 KiB and validates MIME, count, decoded size and base64", async () => {
    const image = { mimeType: "image/png", data: btoa("x".repeat(70_000)) };

    const send = (images: readonly { mimeType: string; data: string }[]) =>
      SELF.fetch("https://worker/api/sessions/missing/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "Review this", requestId: crypto.randomUUID(), images }),
      });

    expect((await send([image])).status).toBe(404);

    for (const images of [
      Array.from({ length: 5 }, () => image),
      [{ ...image, mimeType: "image/svg+xml" }],
      [{ ...image, data: "A" }],
      [{ ...image, data: "====" }],
      [{ ...image, data: "YQ=" }],
      [{ ...image, data: "YR==" }],
      [{ ...image, data: "" }],
      [{ ...image, data: btoa("x".repeat(5 * 1024 * 1024 + 1)) }],
    ]) {
      expect((await send(images)).status).toBe(400);
    }
  });
});
