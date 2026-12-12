import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  CompactionEntry,
  configure,
  InboxDoc,
  type ConversationId,
} from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Snapshot, Live } from "../src/transcript";
import { documentBlock } from "../src/document-block";
import { queueInput } from "./queue-input";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
});

afterEach(() => vi.restoreAllMocks());

it("promotes the original queued input atomically without duplication or crossing sessions", async () => {
  let release!: (body: string) => void;

  const blocked = new Promise<string>((resolve) => {
    release = resolve;
  });

  let finish!: () => void;

  const next = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const model = mockFetch(async () => {
    await next;

    return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
  });

  model.mockImplementationOnce(
    async () =>
      new Response(await blocked, {
        headers: { "Content-Type": "text/event-stream" },
      }),
  );

  const create = async () => {
    const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });

    return (await response.json<{ id: string }>()).id;
  };

  const id = await create();
  const other = await create();

  const send = async (content: string) => {
    const response = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(202);

    return (await response.json<{ submissionId: number }>()).submissionId;
  };

  const steer = (session: string, submissionId: number) =>
    SELF.fetch(`https://worker/api/sessions/${session}/queue/${submissionId}/steer`, {
      method: "POST",
      headers,
    });

  try {
    const first = await send("Work on this");
    await expect.poll(() => model.mock.calls.length).toBeGreaterThan(0);
    // Queued as an older web app queued the owner's messages: the owner's sends no longer queue.
    const queued = await queueInput(id, "Actually, use pnpm", "followUp", true);
    const later = await queueInput(id, "Then run tests", "followUp", true);

    expect((await steer(other, queued)).status).toBe(409);
    expect((await steer(id, first)).status).toBe(409);
    expect((await steer(id, queued)).status).toBe(202);
    expect((await steer(id, queued)).status).toBe(202);

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
      const inbox = await agent["harness"].snapshot(InboxDoc, conversationId, BACKGROUND_CONTEXT);
      expect(inbox?.items).toEqual([
        { id: queued, mode: "steer", content: "Actually, use pnpm" },
        { id: later, mode: "followUp", content: "Then run tests" },
      ]);
    });

    // Complete a tool-calling response. The promoted input must join this run
    // at its tool boundary, while the ordinary follow-up stays queued.
    const call = {
      type: "function_call",
      id: "fc_test",
      call_id: "call_test",
      name: "github",
      arguments: JSON.stringify({ operation: { action: "repositories" } }),
    };

    const events = [
      {
        type: "response.created",
        response: { id: "resp_test", status: "in_progress", output: [] },
      },
      { type: "response.output_item.done", output_index: 0, item: call },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          output: [call],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      },
    ];

    release(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    );

    const read = async () =>
      Schema.decodeUnknownSync(Snapshot)(
        await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).json(),
      );

    await expect
      .poll(
        async () =>
          (await read()).entries
            .flatMap((entry) => entry.model ?? [])
            .filter(
              (message) => message.role === "user" && message.content === "Actually, use pnpm",
            ).length,
      )
      .toBe(1);
    const snapshot = await read();
    expect(Schema.decodeUnknownSync(Live)(snapshot.docs["pi.live"]).run).toBeDefined();
    expect(snapshot.docs["pi.inbox"]).toEqual({
      items: [{ id: later, mode: "followUp", content: "Then run tests" }],
    });
    expect((await steer(id, queued)).status).toBe(409);
  } finally {
    release("");
    finish();
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  }
});

it("steers, withdraws, edits and reorders queued messages, then delivers the queue in its new order", async () => {
  let release!: (body: string) => void;

  const blocked = new Promise<string>((resolve) => {
    release = resolve;
  });

  const requests: string[] = [];

  const model = mockFetch(async (_, init) => {
    requests.push(await new Response(init?.body).text());

    return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
  });

  model.mockImplementationOnce(async (_, init) => {
    requests.push(await new Response(init?.body).text());

    return new Response(await blocked, { headers: { "Content-Type": "text/event-stream" } });
  });

  const create = async () => {
    const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });

    return (await response.json<{ id: string }>()).id;
  };

  const id = await create();
  const other = await create();

  const send = async (content: string) => {
    const response = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(202);

    return (await response.json<{ submissionId: number }>()).submissionId;
  };

  const queue = (session: string, path: string, method: string, body?: string) =>
    SELF.fetch(`https://worker/api/sessions/${session}/queue${path}`, { method, headers, body });

  const reorder = (order: readonly (number | string)[]) =>
    queue(id, "", "PUT", JSON.stringify({ order }));

  const inbox = () =>
    runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
      const value = await agent["harness"].snapshot(InboxDoc, conversationId, BACKGROUND_CONTEXT);

      return value?.items.map((item) => ({ id: item.id, mode: item.mode })) ?? [];
    });

  try {
    const first = await send("Work on this");
    await expect.poll(() => requests.length).toBe(1);

    // Queued as an older web app queued the owner's messages: the owner's sends no longer queue.
    const a = await queueInput(id, "A: first queued", "followUp", true);
    const b = await queueInput(id, "B: second queued", "followUp", true);
    const dropped = await queueInput(id, "Never mind this one", "followUp", true);
    const edited = await queueInput(id, "Fix the typo", "followUp", true);
    const steered = await queueInput(id, "Use pnpm", "steer", true);

    // Another sender's message (a handoff, a schedule) is queued but not the owner's to edit.
    const foreign = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
      const conversation = await agent["harness"].conversation(conversationId, BACKGROUND_CONTEXT);

      const submission = await conversation!.submit(
        { type: "input", content: "Review feedback", whenBusy: "followUp" },
        BACKGROUND_CONTEXT,
      );

      return Number(submission.id);
    });

    expect(await inbox()).toEqual([
      { id: a, mode: "followUp" },
      { id: b, mode: "followUp" },
      { id: dropped, mode: "followUp" },
      { id: edited, mode: "followUp" },
      { id: steered, mode: "steer" },
      { id: foreign, mode: "followUp" },
    ]);

    // The browser's snapshot names the owner's own messages while some are queued.
    const snapshot = await (
      await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })
    ).json<{
      docs: Record<string, { submissions?: number[] }>;
    }>();

    expect(snapshot.docs["app.owner-inputs"]?.submissions).toEqual(
      expect.arrayContaining([a, b, dropped, edited, steered]),
    );
    expect(snapshot.docs["app.owner-inputs"]?.submissions).not.toContain(foreign);

    // Withdrawing: the running input, another session's view and a repeat are refused.
    expect((await queue(id, `/${first}`, "DELETE")).status).toBe(409);
    expect((await queue(other, `/${dropped}`, "DELETE")).status).toBe(409);
    expect((await queue(id, "/0", "DELETE")).status).toBe(400);
    expect((await queue(id, `/${dropped}`, "DELETE")).status).toBe(200);
    expect((await queue(id, `/${dropped}`, "DELETE")).status).toBe(409);

    // Editing takes the owner's text back out of the queue; text they didn't type stays.
    const refused = await queue(id, `/${foreign}/edit`, "POST");
    expect(refused.status).toBe(409);
    const taken = await queue(id, `/${edited}/edit`, "POST");
    expect(taken.status).toBe(200);
    expect(await taken.json()).toEqual({ content: "Fix the typo" });
    expect((await queue(id, `/${edited}/edit`, "POST")).status).toBe(409);

    // A message with an attached PDF can't go back into a draft: refused, and still queued.
    const pdf = await queueInput(
      id,
      [
        documentBlock({
          name: "a.pdf",
          pages: 1,
          reference: `r2://documents/pdf/${"a".repeat(64)}`,
        }),
      ],
      "followUp",
      true,
    );

    expect((await queue(id, `/${pdf}/edit`, "POST")).status).toBe(409);
    expect((await queue(id, `/${pdf}`, "DELETE")).status).toBe(200);

    // Reordering must name exactly the queued follow-ups; steers keep their place.
    expect((await reorder([b, a])).status).toBe(409);
    expect((await reorder([b, a, foreign, steered])).status).toBe(409);
    expect((await reorder([b, b, a])).status).toBe(409);
    expect((await reorder(["b"])).status).toBe(400);
    expect((await reorder([foreign, b, a])).status).toBe(200);

    expect(await inbox()).toEqual([
      { id: foreign, mode: "followUp" },
      { id: b, mode: "followUp" },
      { id: steered, mode: "steer" },
      { id: a, mode: "followUp" },
    ]);

    // Answer the first turn: the steer joins, and the head of the reordered queue runs next.
    const message = {
      type: "message",
      id: "msg_test",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done", annotations: [] }],
    };

    const events = [
      {
        type: "response.created",
        response: { id: "resp_test", status: "in_progress", output: [] },
      },
      { type: "response.output_item.done", output_index: 0, item: message },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          output: [message],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      },
    ];

    release(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    );

    await expect.poll(() => requests.length).toBe(2);

    // One queued message per turn: the rest wait, in the order the owner chose.
    await expect.poll(inbox).toEqual([
      { id: b, mode: "followUp" },
      { id: a, mode: "followUp" },
    ]);

    const next = requests[1]!;

    const order = ["Review feedback", "Use pnpm"].map((text) => next.indexOf(text));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);

    expect(next).not.toContain("B: second queued");
    expect(next).not.toContain("A: first queued");
    expect(next).not.toContain("Never mind this one");
    expect(next).not.toContain("Fix the typo");
  } finally {
    release("");
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  }
});

it.each([20, 100])(
  "leaves new and existing conversations without a turn limit (old limit: %s)",
  async (maxTurns) => {
    const created = await SELF.fetch("https://worker/api/sessions", {
      method: "POST",
      headers,
    });

    expect(created.status).toBe(201);

    const { id } = await created.json<{ id: string }>();

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const harness = agent["harness"];
      const conversationId = await state.storage.get<ConversationId>(`session:${id}`);

      if (!conversationId) throw new Error("Session missing");

      const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
      expect((await conversation!.agent(BACKGROUND_CONTEXT)).maxTurns).toBeUndefined();
      await harness.commit((tx) => configure(tx, conversationId, { maxTurns }), BACKGROUND_CONTEXT);
      await state.storage.delete("migration:unlimited-turns");
    });

    await abortAllDurableObjects();
    await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const harness = agent["harness"];
      const conversationId = await state.storage.get<ConversationId>(`session:${id}`);

      if (!conversationId) throw new Error("Session missing");

      const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
      expect((await conversation!.agent(BACKGROUND_CONTEXT)).maxTurns).toBeUndefined();
      expect(await state.storage.get("migration:unlimited-turns")).toBe(true);
    });
  },
);

it.each(["gpt-6-luna", "claude-haiku-5-5"])(
  "hydrates R2 screenshots for %s after restart without persisting image bytes in Pi",
  async (model) => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
    });
    const requests: string[] = [];
    const data = btoa("screenshot payload ".repeat(4000));

    mockFetch(async (_, init) => {
      const encoded = await new Response(init?.body).arrayBuffer();

      const bytes = new Uint8Array(encoded);

      requests.push(new TextDecoder().decode(bytes));

      return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
    });

    const created = await SELF.fetch("https://worker/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model }),
    });

    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();

    const body = JSON.stringify({
      content: "Review the screenshot",
      requestId: crypto.randomUUID(),
      images: [{ mimeType: "image/png", data }],
    });

    const submit = () =>
      SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
        method: "POST",
        headers,
        body,
      });

    const first = await submit();

    expect(first.status).toBe(202);
    expect(await (await submit()).json()).toEqual(await first.json());

    const read = async () =>
      await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text();

    await expect.poll(read).toContain("model_error");
    expect(requests).toHaveLength(1);
    const stored = await env.SCREENSHOTS.list();

    expect(stored.objects).toHaveLength(1);
    const reference = `r2://${stored.objects[0].key}`;

    expect(requests[0]).toContain(data);
    expect(requests[0]).not.toContain(reference);
    expect(await read()).toContain("r2://screenshots/png/");
    expect(await read()).not.toContain(data);
    await abortAllDurableObjects();

    const next = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "Look again", requestId: crypto.randomUUID() }),
    });

    expect(next.status).toBe(202);
    await expect.poll(() => requests.length).toBe(2);
    await expect.poll(read).toContain("model_error");
    expect(requests[1]).toContain(data);
    expect(requests[1]).not.toContain(reference);
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      for (const table of ["entries", "submissions", "tasks", "documents", "document_revisions"]) {
        const rows = [...state.storage.sql.exec(`SELECT * FROM ${table}`)];

        expect(JSON.stringify(rows)).not.toContain(data);
      }
    });
  },
);

it.each(["gpt-6-luna", "claude-haiku-5-5"])(
  "sends a screenshot-only prompt to %s without an empty text block",
  async (model) => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
    });
    const requests: string[] = [];
    const data = btoa("screenshot only ".repeat(100));

    mockFetch(async (_, init) => {
      requests.push(await new Response(init?.body).text());

      return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
    });

    const created = await SELF.fetch("https://worker/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model }),
    });

    const { id } = await created.json<{ id: string }>();

    const send = (body: { content: string; images?: { mimeType: string; data: string }[] }) =>
      SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: crypto.randomUUID(), ...body }),
      });

    expect((await send({ content: "  " })).status).toBe(400);
    expect((await send({ content: "", images: [] })).status).toBe(400);
    expect(requests).toHaveLength(0);

    expect((await send({ content: "  ", images: [{ mimeType: "image/png", data }] })).status).toBe(
      202,
    );

    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0]).toContain(data);
    expect(requests[0]).not.toMatch(/"text":\s*""/);
  },
);

it.each(["gpt-6-luna", "claude-haiku-5-5"])(
  "sends attached PDFs to %s as the files themselves, after restart too, without persisting their bytes in Pi",
  async (model) => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
    });
    const requests: string[] = [];

    mockFetch(async (_, init) => {
      requests.push(await new Response(init?.body).text());

      return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
    });

    const created = await SELF.fetch("https://worker/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model }),
    });

    const { id } = await created.json<{ id: string }>();

    type DocumentBody = { name: string; mimeType: string; pages: number; data: string };

    const send = (body: {
      content: string;
      documents: DocumentBody[];
      images?: { mimeType: string; data: string }[];
    }) =>
      SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: crypto.randomUUID(), ...body }),
      });

    const read = async () =>
      await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text();

    const data = btoa(`%PDF-1.7\n${"quarterly revenue ".repeat(4000)}`);

    const pdf = (extra: Partial<DocumentBody> = {}): DocumentBody => ({
      name: 'Q3 "report".pdf',
      mimeType: "application/pdf",
      pages: 2,
      data,
      ...extra,
    });

    // Rejected before reaching the model: wrong type, not a PDF, broken base64, too many PDFs,
    // too many pages in all, and attachments past 20 MB together.
    for (const body of [
      { documents: [pdf({ mimeType: "text/plain" })] },
      { documents: [pdf({ data: btoa("not a PDF") })] },
      { documents: [pdf({ data: "%PDF" })] },
      { documents: Array.from({ length: 5 }, () => pdf()) },
      { documents: [pdf({ pages: 60 }), pdf({ pages: 41 })] },
      {
        documents: [pdf({ data: btoa(`%PDF-1.7\n${"x".repeat(100_000)}`) })],
        images: Array.from({ length: 4 }, () => ({
          mimeType: "image/png",
          data: btoa("x".repeat(5 * 1024 * 1024)),
        })),
      },
    ])
      expect((await send({ content: "Summarize", ...body })).status).toBe(400);
    expect(requests).toHaveLength(0);

    expect(
      (await send({ content: "Summarize the revenue section", documents: [pdf()] })).status,
    ).toBe(202);
    await expect.poll(() => requests.length).toBe(1);

    // The provider's own PDF block, after the owner's words; the name can't break out of JSON or
    // the stored block's attribute.
    const native =
      model === "gpt-6-luna"
        ? /"type":\s*"input_file",\s*"filename":\s*"Q3 _report_.pdf",\s*"file_data":\s*"data:application\/pdf;base64,/
        : /"type":\s*"document",\s*"source":\s*\{\s*"type":\s*"base64",\s*"media_type":\s*"application\/pdf",\s*"data":/;

    const expectNative = (request: string) => {
      expect(request).toMatch(native);
      expect(request).toContain(data);
      expect(request).not.toContain('<document name="');
    };

    expectNative(requests[0]);
    expect(requests[0].indexOf("Summarize the revenue section")).toBeLessThan(
      requests[0].search(native),
    );

    const stored = await env.SCREENSHOTS.list({ prefix: "documents/pdf/" });

    expect(stored.objects).toHaveLength(1);
    expect(await read()).toContain(`ref=\\"r2://${stored.objects[0].key}\\"`);
    expect(await read()).not.toContain(data);

    // The rail's index shows the owner's words and counts the PDF.
    const index = await (
      await SELF.fetch(`https://worker/api/sessions/${id}/prompts?through=1000000`, { headers })
    ).json<{ prompts: { text: string; documents?: number }[] }>();

    expect(index.prompts).toEqual([
      expect.objectContaining({ text: "Summarize the revenue section", documents: 1 }),
    ]);

    // A later turn, after a restart, still carries the PDF: it is read back from R2.
    await expect.poll(read).toContain("model_error");
    await abortAllDurableObjects();

    const next = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "Look again", requestId: crypto.randomUUID() }),
    });

    expect(next.status).toBe(202);
    await expect.poll(() => requests.length).toBe(2);
    expectNative(requests[1]);

    // A PDF alone is a whole prompt, with no empty text block for the provider to reject.
    expect((await send({ content: "  ", documents: [pdf({ name: "only.pdf" })] })).status).toBe(
      202,
    );
    await expect.poll(() => requests.length).toBe(3);
    expect(requests[2]).toContain("only.pdf");
    expect(requests[2]).not.toMatch(/"text":\s*""/);

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      for (const table of ["entries", "submissions", "tasks", "documents", "document_revisions"]) {
        const rows = [...state.storage.sql.exec(`SELECT * FROM ${table}`)];

        expect(JSON.stringify(rows)).not.toContain(data);
      }
    });
  },
);

it("pushes an initial snapshot and redacted live updates over an authenticated WebSocket", async () => {
  mockFetch(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
  });

  const { id } = await created.json<{ id: string }>();

  const response = await SELF.fetch(`https://worker/api/sessions/${id}/events`, {
    headers: { ...headers, Upgrade: "websocket", Origin: "https://worker" },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const snapshots: Array<typeof Snapshot.Type> = [];
  socket.addEventListener("message", (event) => {
    expect(String(event.data)).not.toContain("test-refresh");
    snapshots.push(Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(event.data));
  });
  socket.accept();

  try {
    await expect.poll(() => snapshots.length).toBe(1);

    const submitted = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "hide test-refresh", requestId: crypto.randomUUID() }),
    });

    expect(submitted.status).toBe(202);
    await expect
      .poll(() =>
        snapshots
          .at(-1)
          ?.entries.some((entry) =>
            entry.model?.some(
              (message) => message.role === "user" && message.content === "hide [redacted]",
            ),
          ),
      )
      .toBe(true);
    await expect
      .poll(() => {
        const snapshot = snapshots.at(-1);

        return (
          snapshot && Schema.decodeUnknownSync(Live)(snapshot.docs["pi.live"]).runFailure?.reason
        );
      })
      .toBe("model_error");
  } finally {
    socket.close();
  }
});

it("streams over a hibernatable WebSocket that resumes its watch after a wake", async () => {
  mockFetch(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );

  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  const response = await SELF.fetch(`https://worker/api/sessions/${id}/events`, {
    headers: { ...headers, Upgrade: "websocket", Origin: "https://worker" },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const snapshots: Array<typeof Snapshot.Type> = [];
  socket.addEventListener("message", (event) => {
    snapshots.push(Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(event.data));
  });
  socket.accept();

  // A sidebar feed socket hibernates in the same object; resuming streams must leave it open.
  const feedResponse = await SELF.fetch("https://worker/api/events", {
    headers: { ...headers, Upgrade: "websocket", Origin: "https://worker" },
  });

  expect(feedResponse.status).toBe(101);
  const feed = feedResponse.webSocket!;
  let feedClosed = false;
  feed.addEventListener("close", () => {
    feedClosed = true;
  });
  feed.accept();

  const agent = env.AGENT.getByName("owner");

  try {
    await expect.poll(() => snapshots.length).toBe(1);

    // The sign-in this upgrade was registered for (auth-contract.ts's SID), so the socket can be
    // found and closed by tag when that sign-in signs out elsewhere.
    const signedIn = Schema.decodeUnknownSync(Schema.Struct({ sid: Schema.String }))(
      await (await SELF.fetch("https://worker/api/auth", { headers })).json(),
    );

    // Accepted through the hibernation API, tagged with its session for a woken instance, and with
    // its sign-in beside that.
    await runInDurableObject(agent, async (instance, state) => {
      const sockets = state.getWebSockets("stream");
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.deserializeAttachment()).toMatchObject({ session: id });
      expect(state.getTags(sockets[0]!)).toEqual(["stream", `sid:${signedIn.sid}`]);
      // The sidebar feed socket opened below belongs to the same sign-in, so the tag finds both.
      expect(state.getWebSockets(`sid:${signedIn.sid}`)).toHaveLength(2);
      expect(state.getWebSockets("sessions")).toHaveLength(1);

      // Simulate hibernation: drop the in-memory watch, then wake as a new instance would.
      for (const stop of instance.streams.values()) stop();

      expect(instance.streams.size).toBe(0);
      await instance.resumeStreams();
      expect(instance.streams.size).toBe(1);
      expect(state.getWebSockets("sessions")).toHaveLength(1);
    });

    await expect.poll(() => snapshots.length).toBe(2);
    expect(feedClosed).toBe(false);

    const submitted = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "after wake", requestId: crypto.randomUUID() }),
    });

    expect(submitted.status).toBe(202);
    await expect
      .poll(() =>
        snapshots
          .at(-1)
          ?.entries.some((entry) =>
            entry.model?.some(
              (message) => message.role === "user" && message.content === "after wake",
            ),
          ),
      )
      .toBe(true);
  } finally {
    socket.close();
    feed.close();
  }

  await expect.poll(() => runInDurableObject(agent, (instance) => instance.streams.size)).toBe(0);
});

it("retains model failure details in the real transcript and browser live-state contract", async () => {
  mockFetch(async () =>
    Response.json(
      {
        error: {
          message: "The selected model is unavailable for this account",
          type: "invalid_request_error",
          code: "model_not_found",
        },
      },
      { status: 400 },
    ),
  );

  const response = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "gpt-6.1-terra" }),
  });

  const { id } = await response.json<{ id: string }>();

  const submitted = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "hi", requestId: crypto.randomUUID() }),
  });

  expect(submitted.status).toBe(202);

  const read = async () =>
    Schema.decodeUnknownSync(Snapshot)(
      await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).json(),
    );

  await expect
    .poll(
      async () => {
        const snapshot = await read();

        return Schema.decodeUnknownSync(Live)(snapshot.docs["pi.live"]).runFailure?.reason;
      },
      { timeout: 4000 },
    )
    .toBe("model_error");
  await abortAllDurableObjects();
  const snapshot = await read();
  const live = Schema.decodeUnknownSync(Live)(snapshot.docs["pi.live"]);
  expect(live.run).toBeUndefined();
  expect(live.runFailure?.detail).toContain("The selected model is unavailable");

  const assistant = snapshot.entries
    .flatMap((entry) => entry.model ?? [])
    .find((message) => message.role === "assistant");

  expect(assistant?.stopReason).toBe("error");
  expect(assistant?.errorMessage).toContain("The selected model is unavailable");
  expect(assistant?.content).toEqual([]);
});

it.each([
  { model: undefined, expectedModel: "gpt-6-luna" },
  { model: "gpt-6-sol", expectedModel: "gpt-6-sol" },
])(
  "runs $expectedModel through the Codex SSE adapter with durable model selection and deduplication",
  async ({ model, expectedModel }) => {
    const fetch = mockFetch(async (url, init) => {
      expect(String(url)).toContain("api.openai.com/v1/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${access}`);

      const encoded = await new Response(init?.body).arrayBuffer();

      const bytes = new Uint8Array(encoded);

      const request = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ model: Schema.String })),
      )(new TextDecoder().decode(bytes));

      expect(request.model).toBe(expectedModel);

      const message = {
        type: "message",
        id: "msg_test",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Hello from Codex", annotations: [] }],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_test", status: "in_progress", output: [] },
        },
        { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
        {
          type: "response.content_part.added",
          output_index: 0,
          content_index: 0,
          item_id: "msg_test",
          part: { type: "output_text", text: "", annotations: [] },
        },
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          item_id: "msg_test",
          delta: "Hello from Codex",
        },
        { type: "response.output_item.done", output_index: 0, item: message },
        {
          type: "response.completed",
          response: {
            id: "resp_test",
            status: "completed",
            output: [message],
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              total_tokens: 14,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        },
      ];

      return new Response(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });

    const created = await SELF.fetch("https://worker/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model }),
    });

    expect(created.status).toBe(201);
    const session = await created.json<{ id: string; model: string }>();
    expect(session.model).toBe(expectedModel);
    const { id } = session;
    const other = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(other.status).toBe(201);
    expect(await other.json()).toMatchObject({ model: "gpt-6-luna" });
    // Creating another session and recovering the object must not change this model.
    await abortAllDurableObjects();

    const body = JSON.stringify({
      content: "Say hello. Use Bearer abc",
      requestId: crypto.randomUUID(),
    });

    const submit = () =>
      SELF.fetch(`https://worker/api/sessions/${id}/messages`, { method: "POST", headers, body });

    const first = await submit();
    expect(first.status).toBe(202);
    const receipt = await first.json();
    const second = await submit();
    expect(await second.json()).toEqual(receipt);
    await expect
      .poll(
        async () => {
          const response = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

          return response.text();
        },
        { timeout: 4000 },
      )
      .toContain("Hello from Codex");
    expect(fetch).toHaveBeenCalledTimes(1);
    await abortAllDurableObjects();
    const transcript = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });
    expect(transcript.status).toBe(200);
    expect(transcript.headers.get("Content-Type")).toContain("application/json");
    const snapshot = await transcript.json();
    // Decode a real Pi transcript with the browser contract, not a hand-written wire fixture.
    const browserSnapshot = Schema.decodeUnknownSync(Snapshot)(snapshot);
    expect(browserSnapshot.entries.length).toBeGreaterThan(0);
    expect(
      browserSnapshot.entries.some((entry) =>
        entry.model?.some((message) => message.role === "assistant"),
      ),
    ).toBe(true);
    const text = JSON.stringify(snapshot);
    expect(text).toContain("Use Bearer [redacted]");
    expect(text).not.toContain("Bearer abc");
    expect(text).toContain("Hello from Codex");
    expect(text).not.toContain(access);
    expect(text).not.toContain("test-refresh");
  },
);

it("stores the requested thinking level and changes it for an existing session", async () => {
  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ thinkingLevel: "high" }),
  });

  expect(created.status).toBe(201);
  const { id, thinkingLevel } = await created.json<{ id: string; thinkingLevel: string }>();
  expect(thinkingLevel).toBe("high");

  const level = async () => {
    const sessions = await (
      await SELF.fetch("https://worker/api/sessions", { headers })
    ).json<{ id: string; thinkingLevel?: string }[]>();

    return sessions.find((session) => session.id === id)?.thinkingLevel;
  };

  expect(await level()).toBe("high");

  const settings = (body: string, session = id) =>
    SELF.fetch(`https://worker/api/sessions/${session}/settings`, { method: "PUT", headers, body });

  expect((await settings(JSON.stringify({ thinkingLevel: "xhigh" }))).status).toBe(200);
  expect(await level()).toBe("xhigh");
  expect((await settings(JSON.stringify({ thinkingLevel: "extreme" }))).status).toBe(400);
  expect((await settings(JSON.stringify({ thinkingLevel: "low" }), "missing")).status).toBe(404);
  expect(await level()).toBe("xhigh");

  const plain = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  expect((await plain.json<{ thinkingLevel: string }>()).thinkingLevel).toBe("medium");
});

it("switches an existing session's model, refusing providers that aren't connected", async () => {
  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "gpt-6-luna", thinkingLevel: "high" }),
  });

  expect(created.status).toBe(201);
  const { id } = await created.json<{ id: string }>();

  const current = async () => {
    const sessions = await (
      await SELF.fetch("https://worker/api/sessions", { headers })
    ).json<{ id: string; model: string; thinkingLevel?: string }[]>();

    const session = sessions.find((item) => item.id === id);

    return { model: session?.model, thinkingLevel: session?.thinkingLevel };
  };

  const settings = (body: { model?: string; thinkingLevel?: string }, session = id) =>
    SELF.fetch(`https://worker/api/sessions/${session}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });

  const switched = await settings({ model: "gpt-6-sol" });
  expect(switched.status).toBe(200);
  // The response carries the effort the new model runs at (here unchanged).
  expect(await switched.json()).toEqual({ model: "gpt-6-sol", thinkingLevel: "high" });
  expect(await current()).toEqual({ model: "gpt-6-sol", thinkingLevel: "high" });

  const refused = await settings({ model: "claude-opus-5-5" });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "Connect your Claude subscription first" });
  expect((await settings({ model: "gpt-0-unknown" })).status).toBe(400);
  expect((await settings({})).status).toBe(400);
  expect((await settings({ model: "gpt-6-sol" }, "missing")).status).toBe(404);
  expect(await current()).toEqual({ model: "gpt-6-sol", thinkingLevel: "high" });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  const both = await settings({ model: "claude-opus-5-5", thinkingLevel: "low" });
  expect(both.status).toBe(200);
  await abortAllDurableObjects();
  expect(await current()).toEqual({ model: "claude-opus-5-5", thinkingLevel: "low" });
});

it("keeps a compaction summary out of the rail's prompt index", async () => {
  // No provider: every run fails at the model, which is enough to commit each prompt's entry.
  mockFetch(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );

  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  const prompts = async () =>
    (
      await SELF.fetch(`https://worker/api/sessions/${id}/prompts?through=1000000`, { headers })
    ).json<{ prompts: { text: string }[] }>();

  const send = async (content: string) => {
    const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

    expect(sent.status).toBe(202);
  };

  await send("First task");
  await expect.poll(async () => (await prompts()).prompts.length).toBe(1);

  // A compaction summary is Pi's user-role message nobody typed: it must not become a prompt.
  await runInDurableObject(env.AGENT.getByName("owner"), async (instance, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;

    await instance["harness"].commit(async (tx) => {
      await tx.appendEntry(conversationId, {
        kind: CompactionEntry.kind,
        model: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nEarlier: the sample dashboard's totals card.\n</summary>",
              },
            ],
            timestamp: Date.now(),
          },
        ],
        data: { reason: "threshold" },
      });
    }, BACKGROUND_CONTEXT);
  });

  await send("Second task");
  await expect
    .poll(async () => (await prompts()).prompts.map((prompt) => prompt.text))
    .toEqual(["First task", "Second task"]);

  const body = await (
    await SELF.fetch(`https://worker/api/sessions/${id}/prompts?through=1000000`, { headers })
  ).text();

  expect(body).not.toContain("compacted into the following summary");
});

it("ends a prompt's turn at a compaction summary, as the transcript does", async () => {
  mockFetch(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );

  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  // A compaction can land between a prompt and its reply (the threshold case in
  // test/long-turn.test.ts). The browser starts a promptless turn at it, so the reply belongs to no
  // rail card; the indexed card must agree, or loading the history would strip its reply.
  await runInDurableObject(env.AGENT.getByName("owner"), async (instance, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;

    await instance["harness"].commit(async (tx) => {
      await tx.appendEntry(conversationId, {
        kind: "pi.user",
        model: [{ role: "user", content: "Continue the work", timestamp: 1 }],
      });
      await tx.appendEntry(conversationId, {
        kind: CompactionEntry.kind,
        model: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nEarlier: the sample dashboard.\n</summary>",
              },
            ],
            timestamp: 2,
          },
        ],
        data: { reason: "threshold" },
      });
      await tx.appendEntry(conversationId, {
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Continued successfully" }],
            api: "openai-codex-responses",
            provider: "openai",
            model: "gpt-6-luna",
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
          },
        ],
      });
    }, BACKGROUND_CONTEXT);
  });

  const body = await (
    await SELF.fetch(`https://worker/api/sessions/${id}/prompts?through=1000000`, { headers })
  ).text();

  // The summary is no prompt, and the prompt before it claims no reply.
  expect(
    JSON.parse(body).prompts.map(({ text, reply }: { text: string; reply?: string }) => ({
      text,
      reply,
    })),
  ).toEqual([{ text: "Continue the work", reply: undefined }]);
  expect(body).not.toContain("compacted into the following summary");
});

it("keeps an odd-shaped compaction entry as ordinary prompts, as the transcript does", async () => {
  mockFetch(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );

  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (instance, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;

    // Not the shape the transcript shows as a notice (exactly one user message carrying a summary),
    // so both sides keep it as the owner's messages rather than a notice here and a prompt there.
    await instance["harness"].commit(async (tx) => {
      await tx.appendEntry(conversationId, {
        kind: CompactionEntry.kind,
        model: [
          { role: "user", content: "First odd message", timestamp: 1 },
          { role: "user", content: "Second odd message", timestamp: 2 },
        ],
        data: { reason: "threshold" },
      });
    }, BACKGROUND_CONTEXT);
  });

  const prompts = await (
    await SELF.fetch(`https://worker/api/sessions/${id}/prompts?through=1000000`, { headers })
  ).json<{ prompts: { text: string }[] }>();

  expect(prompts.prompts.map(({ text }) => text)).toEqual([
    "First odd message",
    "Second odd message",
  ]);
});
