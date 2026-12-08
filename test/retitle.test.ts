import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SavedSession } from "../src/session-contracts";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { AutomationRunDoc } from "../src/automations";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import type { RetitleToolInput } from "../src/session-title";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { headers, signIn } from "./session";

const token = `sk-ant-oat01-${"b".repeat(64)}`;

const openaiAccess = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A Codex Responses SSE stream answering `text`, in the shape test/titles.ts uses. */
function codex(text: string) {
  const item = {
    type: "message",
    id: "msg_title",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_title", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_title",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type ClaudeRequest = {
  model: string;
  tools?: { name: string }[];
  messages: unknown[];
};

/** A Claude SSE response with one text or tool_use block. */
function claude(block: { text: string } | { tool: string; input?: typeof RetitleToolInput.Type }) {
  const content =
    "text" in block
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: block.text },
          },
        ]
      : [
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_retitle", name: block.tool, input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) },
          },
        ];

  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_retitle",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    ...content,
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "text" in block ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** Every message as JSON, enough to find the prompt text in it. */
const text = (request: ClaudeRequest) => JSON.stringify(request.messages);

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
    await state.storage.delete("credential:openai");
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function sessions() {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });

  return response.json<SavedSession[]>();
}

it("retitles a session on the cheapest model of the default provider", async () => {
  const titleRequests: ClaudeRequest[] = [];
  let turns = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (!request.url.includes("/v1/messages")) return new Response("{}");

    const body = await request.json<ClaudeRequest>();

    // The one-shot carries no tools; the session's own turns carry every tool.
    if (!body.tools?.length) {
      // Saving the token also probes Claude without tools.
      if (text(body).includes("short title")) titleRequests.push(body);

      return claude({ text: '"Add onboarding flow."' });
    }

    turns++;

    return turns === 1 ? claude({ tool: "retitle_session" }) : claude({ text: "Renamed" });
  });

  const saved = await SELF.fetch("https://worker/api/auth/anthropic", {
    method: "PUT",
    headers,
    body: JSON.stringify({ token }),
  });

  expect(saved.status).toBe(200);

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "claude-sonnet-5-5" }),
  });

  const { id } = await created.json<{ id: string }>();

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Build the onboarding flow for new users\nWith three steps",
      requestId: crypto.randomUUID(),
    }),
  });

  expect(sent.status).toBe(202);

  await expect
    .poll(async () => (await sessions()).find((session) => session.id === id)?.title, {
      timeout: 10_000,
    })
    .toBe("Add onboarding flow");

  expect(titleRequests).toHaveLength(1);
  // Claude is the only connected provider, so its cheapest model names the session.
  expect(titleRequests[0]?.model).toBe("claude-haiku-5-5");
  expect(text(titleRequests[0]!)).toContain("Build the onboarding flow for new users");

  // The session keeps running on its own model.
  expect((await sessions()).find((session) => session.id === id)?.model).toBe("claude-sonnet-5-5");
});

it("titles a session on a connected provider when the saved default's subscription is disconnected", async () => {
  const titleRequests: { url: string; model: string }[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const body = await request.text();

    if (body.includes("short title")) {
      const { model } = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ model: Schema.String })),
      )(body);

      titleRequests.push({ url: request.url, model });

      return codex("Titled on the connected provider");
    }

    return codex("Done");
  });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: openaiAccess,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  // The saved default is Claude with a GPT fallback; both subscriptions are connected now.
  const saved = await SELF.fetch("https://worker/api/settings/model", {
    method: "PUT",
    headers,
    body: JSON.stringify({ model: "claude-opus-5-5", fallbackModel: "gpt-6.2-sol" }),
  });

  expect(saved.status).toBe(200);

  // Claude goes away: a new session starts on the fallback, and its title must still be generated.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: "{}",
  });

  const { id } = await created.json<{ id: string }>();
  expect((await sessions()).find((session) => session.id === id)?.model).toBe("gpt-6.2-sol");

  await runOnce(id, "Fix the checkout bug\nIt fails one run in ten");

  await expect
    .poll(async () => (await sessions()).find((session) => session.id === id)?.title, {
      timeout: 10_000,
    })
    .toBe("Titled on the connected provider");

  // Claude is disconnected, so the fixed one-shot uses the connected provider's cheapest model.
  expect(titleRequests).toHaveLength(1);
  expect(titleRequests[0]?.url).toContain("api.openai.com");
  expect(titleRequests[0]?.model).toBe("gpt-6-luna");

  // Naming the session never moves it: it is still on the fallback its run started on.
  expect((await sessions()).find((session) => session.id === id)?.model).toBe("gpt-6.2-sol");
}, 30_000);

/** Claude answers each turn with `reply`; title requests are counted and get `title`. */
function titledModel(title: () => Response) {
  const titleRequests: ClaudeRequest[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (!request.url.includes("/v1/messages")) return new Response("{}");

    const body = await request.json<ClaudeRequest>();

    if (text(body).includes("short title")) {
      titleRequests.push(body);

      return title();
    }

    return claude({ text: "Done" });
  });

  return titleRequests;
}

async function connectClaude() {
  const saved = await SELF.fetch("https://worker/api/auth/anthropic", {
    method: "PUT",
    headers,
    body: JSON.stringify({ token }),
  });

  expect(saved.status).toBe(200);
}

async function newSession() {
  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "claude-sonnet-5-5" }),
  });

  return (await created.json<{ id: string }>()).id;
}

/**
 * Send a prompt and wait for its run to end: the status line (session-status.ts) is saved in the
 * same afterRun hook that starts the automatic title, so a new `status.at` marks the hook ran.
 */
async function runOnce(id: string, content: string) {
  const before = (await sessions()).find((session) => session.id === id)?.status?.at;

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);
  await expect
    .poll(
      async () => {
        const session = (await sessions()).find((session) => session.id === id);

        return !session?.running && session?.status !== undefined && session.status.at !== before;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

/** Let the afterRun hook's background title attempt make its request, if it is going to. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

async function conversationOf(id: string, storage: DurableObjectStorage) {
  return (await storage.get<ConversationId>(`session:${id}`))!;
}

it("titles a new session after its first run, and only after its first", async () => {
  const titleRequests = titledModel(() => claude({ text: "Plan the billing migration" }));

  await connectClaude();
  const id = await newSession();
  await runOnce(id, "Work out how to move billing to the new provider\nWith a rollback plan");

  await expect
    .poll(async () => (await sessions()).find((session) => session.id === id)?.title, {
      timeout: 10_000,
    })
    .toBe("Plan the billing migration");
  expect(titleRequests).toHaveLength(1);
  expect(titleRequests[0]?.model).toBe("claude-haiku-5-5");
  expect(text(titleRequests[0]!)).toContain("Work out how to move billing");

  await runOnce(id, "Now write the rollback plan");
  await settle();

  expect(titleRequests).toHaveLength(1);
  expect((await sessions()).find((session) => session.id === id)?.title).toBe(
    "Plan the billing migration",
  );
});

it("tries the automatic title once, keeping the first line when generation fails", async () => {
  const titleRequests = titledModel(() =>
    Response.json(
      { type: "error", error: { type: "invalid_request_error", message: "No titles today" } },
      { status: 400 },
    ),
  );

  await connectClaude();
  const id = await newSession();
  await runOnce(id, "Fix the flaky checkout test\nIt fails one run in ten");
  await expect.poll(() => titleRequests.length, { timeout: 10_000 }).toBe(1);
  await settle();

  expect((await sessions()).find((session) => session.id === id)?.title).toBe(
    "Fix the flaky checkout test",
  );

  // The failure isn't retried on later runs: one cheap call per session, at most.
  await runOnce(id, "Try again");
  await settle();

  expect(titleRequests).toHaveLength(1);
  expect((await sessions()).find((session) => session.id === id)?.title).toBe(
    "Fix the flaky checkout test",
  );
});

it("leaves titled sessions, automatic reviews and automation runs to their own titles", async () => {
  const titleRequests = titledModel(() => claude({ text: "Should not be used" }));

  await connectClaude();
  const titled = await newSession();
  const review = await newSession();
  const nightly = await newSession();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const titledId = await conversationOf(titled, state.storage);
    const reviewId = await conversationOf(review, state.storage);
    const nightlyId = await conversationOf(nightly, state.storage);

    // Named already, as retitle_session does.
    await state.storage.put(sessionMetadataKey(titledId), {
      ...(await state.storage.get<SessionMetadata>(sessionMetadataKey(titledId))),
      title: "Named by hand",
    });

    // As github-inbox.ts admits an automatic review and automations.ts starts a run.
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, reviewId)).config = workspaceConfig(
        { repository: "octo/app", ref: "refs/pull/12/head" },
        String(reviewId),
        { readOnly: true },
      );
      (await tx.doc(AutomationRunDoc, nightlyId)).run = {
        automationId: "nightly",
        name: "Nightly dependency check",
        trigger: "schedule",
        mcpServers: [],
      };
    }, BACKGROUND_CONTEXT);
  });

  await runOnce(titled, "Something else entirely");
  await runOnce(review, "Review this pull request");
  await runOnce(nightly, "Check the dependencies");
  await settle();

  expect(titleRequests).toHaveLength(0);

  const listed = await sessions();
  expect(listed.find((session) => session.id === titled)?.title).toBe("Named by hand");
  expect(listed.find((session) => session.id === nightly)?.title).toBe("Check the dependencies");
});

it("keeps an explicit retitle made while the automatic title was still generating", async () => {
  let released = false;

  /** Answers the automatic title once released, built in the Agent's own I/O context. */
  const automatic = async () => {
    while (!released) await new Promise((resolve) => setTimeout(resolve, 20));

    return claude({ text: "Plan the billing migration" });
  };

  let titleRequests = 0;
  let turns = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (!request.url.includes("/v1/messages")) return new Response("{}");

    const body = await request.json<ClaudeRequest>();

    if (text(body).includes("short title")) {
      titleRequests++;

      // The first run's automatic title is slow; the follow-up's retitle_session answers at once.
      return titleRequests === 1 ? automatic() : claude({ text: "Write the rollback plan" });
    }

    turns++;

    return turns === 2 ? claude({ tool: "retitle_session" }) : claude({ text: "Done" });
  });

  await connectClaude();
  const id = await newSession();
  await runOnce(id, "Work out how to move billing to the new provider");
  await expect.poll(() => titleRequests, { timeout: 10_000 }).toBe(1);

  await runOnce(id, "Now write the rollback plan, and rename this session");
  await expect
    .poll(async () => (await sessions()).find((session) => session.id === id)?.title, {
      timeout: 10_000,
    })
    .toBe("Write the rollback plan");

  released = true;
  await settle();

  expect(titleRequests).toBe(2);
  expect((await sessions()).find((session) => session.id === id)?.title).toBe(
    "Write the rollback plan",
  );
});

/** Give a session a title, as retitle_session does, so its automatic title leaves it alone. */
async function nameByHand(id: string, title: string) {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const key = sessionMetadataKey(await conversationOf(id, state.storage));

    await state.storage.put(key, { ...(await state.storage.get<SessionMetadata>(key)), title });
  });
}

/**
 * Claude calls retitle_session with `input` on each prompt, then answers its result; the tool
 * results and any title requests are recorded.
 */
function retitleCall(input: typeof RetitleToolInput.Type) {
  const titleRequests: ClaudeRequest[] = [];
  const results: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    const sent = new Request(request, init);

    if (!sent.url.includes("/v1/messages")) return new Response("{}");

    const body = await sent.json<ClaudeRequest>();

    if (text(body).includes("short title")) {
      titleRequests.push(body);

      return claude({ text: "Generated title" });
    }

    const messages = text(body);

    // The tool's result continues the turn (without the tools again): record it and answer.
    if (messages.includes("tool_result")) {
      results.push(messages);

      return claude({ text: "Renamed" });
    }

    if (!body.tools?.length) return claude({ text: "Done" });

    return claude({ tool: "retitle_session", input });
  });

  return { titleRequests, results };
}

it("sets an exact title without asking a model", async () => {
  const { titleRequests, results } = retitleCall({ title: "  Dolly  " });

  await connectClaude();
  const id = await newSession();

  await nameByHand(id, "Old name");

  await runOnce(id, "Rename this session to just: Dolly");
  await settle();

  expect((await sessions()).find((session) => session.id === id)?.title).toBe("Dolly");
  expect(titleRequests).toHaveLength(0);
  expect(results).toHaveLength(1);
  expect(results[0]).toContain('\\"title\\":\\"Dolly\\"');
  expect(results[0]).toContain('\\"previous\\":\\"Old name\\"');
});

it("rejects an empty exact title and keeps the current one", async () => {
  const { titleRequests, results } = retitleCall({ title: "   " });

  await connectClaude();
  const id = await newSession();

  await nameByHand(id, "Keep this name");

  await runOnce(id, "Rename this session to nothing");
  await settle();

  expect((await sessions()).find((session) => session.id === id)?.title).toBe("Keep this name");
  expect(titleRequests).toHaveLength(0);
  expect(results).toHaveLength(1);
  expect(results[0]).toContain("The title is empty");
});

it("rejects an exact title with a line break or over the length cap", async () => {
  for (const [title, error] of [
    ["Two\nlines", "control characters or line breaks"],
    ["x".repeat(61), "longer than 60 characters"],
  ]) {
    vi.restoreAllMocks();
    const { titleRequests, results } = retitleCall({ title });

    await connectClaude();
    const id = await newSession();

    await nameByHand(id, "Keep this name");

    await runOnce(id, "Rename this session");
    await settle();

    expect(results[0]).toContain(error);
    expect(titleRequests).toHaveLength(0);
    expect((await sessions()).find((session) => session.id === id)?.title).toBe("Keep this name");
  }
});

/** A plain MCP header secret no generic token pattern matches, stored over HTTP. */
const MCP_SECRET = "plainsecret123456";

async function storeMcpSecret(secret = MCP_SECRET) {
  const added = await SELF.fetch("https://worker/api/connections/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      // A fixed name: test/setup.ts clears stored servers before each test, so a rerun never
      // finds one already there. If it did, adding it would fail with "already exists".
      name: "keyed",
      url: "https://keyed.example/mcp",
      headers: { "X-Secret-Key": secret },
    }),
  });

  expect(added.status).toBe(200);
}

it("redacts a stored MCP header value from an exact title", async () => {
  const secret = MCP_SECRET;
  const { results } = retitleCall({ title: `Use ${secret} here` });

  await connectClaude();
  await storeMcpSecret();

  const id = await newSession();
  await nameByHand(id, "Old name");
  await runOnce(id, "Rename this session");
  await settle();

  const title = (await sessions()).find((session) => session.id === id)?.title;

  expect(title).not.toContain(secret);
  expect(title).toMatch(/^Use .+ here$/);
  expect(results[0]).not.toContain(secret);
});

it("refuses an exact title for the chief of staff, which is titled by its name", async () => {
  const { titleRequests, results } = retitleCall({ title: "Dolly" });

  await connectClaude();
  const id = await newSession();
  await nameByHand(id, "Old name");

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put(CHIEF_KEY, {
      session: id,
      conversation: await conversationOf(id, state.storage),
    } satisfies ChiefRecord);
  });

  await runOnce(id, "Rename this session to just: Dolly");
  await settle();

  expect(results[0]).toContain("The chief of staff is always titled by its name");
  expect(titleRequests).toHaveLength(0);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const key = sessionMetadataKey(await conversationOf(id, state.storage));

    expect((await state.storage.get<SessionMetadata>(key))?.title).toBe("Old name");
  });
});

it("still regenerates the title when no title is passed", async () => {
  const { titleRequests, results } = retitleCall({ title: null });

  await connectClaude();
  const id = await newSession();

  await nameByHand(id, "Old name");

  await runOnce(id, "Work on something new now");
  await expect
    .poll(async () => (await sessions()).find((session) => session.id === id)?.title, {
      timeout: 10_000,
    })
    .toBe("Generated title");

  expect(titleRequests).toHaveLength(1);
  expect(titleRequests[0]?.model).toBe("claude-haiku-5-5");
  expect(results[0]).toContain("claude-haiku-5-5");
});

it("redacts a stored MCP header value from a regenerated title", async () => {
  const titleRequests = titledModel(() => claude({ text: `Rotate ${MCP_SECRET} now` }));

  await connectClaude();
  await storeMcpSecret();
  const id = await newSession();

  // Untitled, so the automatic title after the first run takes the regenerate path.
  await runOnce(id, "Rotate the key");
  await expect.poll(() => titleRequests.length, { timeout: 10_000 }).toBe(1);
  await expect
    .poll(async () => (await sessions()).find((session) => session.id === id)?.title, {
      timeout: 10_000,
    })
    .toMatch(/^Rotate .+ now$/);

  expect((await sessions()).find((session) => session.id === id)?.title).not.toContain(MCP_SECRET);
});

it("redacts a long MCP header value the title would clip", async () => {
  const secret = "q".repeat(16) + "Z".repeat(16);

  // 30 characters before the key, so the 60-character cap would keep its first 30.
  const titleRequests = titledModel(() =>
    claude({ text: `Rotate the production MCP key ${secret}` }),
  );

  await connectClaude();
  await storeMcpSecret(secret);
  const id = await newSession();

  await runOnce(id, "Rotate the key");
  await expect.poll(() => titleRequests.length, { timeout: 10_000 }).toBe(1);
  await expect
    .poll(async () => (await sessions()).find((session) => session.id === id)?.title, {
      timeout: 10_000,
    })
    .toBe("Rotate the production MCP key [redacted]");
});

it("lists stored and first-line titles with MCP secrets redacted", async () => {
  // Title calls fail, so the untitled session keeps its first line.
  titledModel(() =>
    Response.json(
      { type: "error", error: { type: "invalid_request_error", message: "No titles today" } },
      { status: 400 },
    ),
  );

  await connectClaude();
  await storeMcpSecret();
  const stored = await newSession();
  const untitled = await newSession();

  // A title saved before titles were redacted against MCP secrets.
  await nameByHand(stored, `Rotate ${MCP_SECRET} now`);
  await runOnce(untitled, `Use ${MCP_SECRET} for the deploy\nThen report`);

  const listed = await sessions();

  expect(listed.find((session) => session.id === stored)?.title).toBe("Rotate [redacted] now");
  expect(listed.find((session) => session.id === untitled)?.title).toBe(
    "Use [redacted] for the deploy",
  );
});

/** Spawn a child of `parent` over HTTP, as the web app and spawn_task do. */
async function spawnChild(parent: string, content: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBe(202);

  return (await response.json<{ id: string }>()).id;
}

const SPAWN_PROMPT =
  "Repository: octo/app (PUBLIC). Goal: make chat links open in a new browser tab instead of replacing the app.\nKeep the change focused and add tests.";

/** Whether a title request is the spawned-task one (session-title.ts spawnTitlePrompt). */
const spawnTitle = (request: ClaudeRequest) => text(request).includes("narrow sidebar");

it("names a spawned session from its task at once, without its boilerplate, while its first run works", async () => {
  const titleRequests: ClaudeRequest[] = [];
  let released = false;
  let turns = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (!request.url.includes("/v1/messages")) return new Response("{}");

    const body = await request.json<ClaudeRequest>();

    if (text(body).includes("short title")) {
      titleRequests.push(body);

      return claude({ text: 'Title: "Open chat links in new tabs."' });
    }

    if (!body.tools?.length) return claude({ text: "ok" });

    // The child's own first run holds until the title has landed: titling never waits for it.
    turns++;

    while (!released) await new Promise((resolve) => setTimeout(resolve, 20));

    return claude({ text: "Done" });
  });

  await connectClaude();
  const parent = await newSession();
  const child = await spawnChild(parent, SPAWN_PROMPT);

  await expect
    .poll(async () => (await sessions()).find((session) => session.id === child)?.title, {
      timeout: 10_000,
    })
    .toBe("Open chat links in new tabs");
  expect(turns).toBe(1);
  expect((await sessions()).find((session) => session.id === child)?.running).toBe(true);

  expect(titleRequests).toHaveLength(1);
  const [request] = titleRequests;
  expect(spawnTitle(request!)).toBe(true);
  expect(request?.model).toBe("claude-haiku-5-5");
  // The task without its lead-ins or the worker briefing appended to the child's prompt.
  const task = text(request!).split("Task:").at(-1) ?? "";
  expect(task).toContain('\\"\\"\\"\\nmake chat links open in a new browser tab');
  expect(task).not.toContain("octo/app");
  expect(task).not.toContain("Goal:");
  expect(task).not.toContain("worker session");

  released = true;
  await expect
    .poll(async () => (await sessions()).find((session) => session.id === child)?.running, {
      timeout: 10_000,
    })
    .toBe(false);
  await settle();

  // Titled already, so the automatic title after the first run makes no second call.
  expect(titleRequests).toHaveLength(1);
  expect((await sessions()).find((session) => session.id === child)?.title).toBe(
    "Open chat links in new tabs",
  );
});

it("falls back quietly to the first-run title when the spawned title is unusable", async () => {
  const titleRequests: ClaudeRequest[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (!request.url.includes("/v1/messages")) return new Response("{}");

    const body = await request.json<ClaudeRequest>();

    if (text(body).includes("short title")) {
      titleRequests.push(body);

      // The spawn-time answer is prose, not a title; the after-first-run one is usable.
      return claude({
        text: spawnTitle(body)
          ? "I think this task is about links. It needs a title."
          : "Open links in new tabs",
      });
    }

    return claude({ text: "Done" });
  });

  await connectClaude();
  const parent = await newSession();
  const child = await spawnChild(parent, SPAWN_PROMPT);

  await expect
    .poll(async () => (await sessions()).find((session) => session.id === child)?.title, {
      timeout: 10_000,
    })
    .toBe("Open links in new tabs");
  expect(titleRequests.map(spawnTitle)).toEqual([true, false]);
});

it("redacts a stored MCP header value from a spawned session's title", async () => {
  const titleRequests = titledModel(() => claude({ text: `Rotate ${MCP_SECRET} now` }));

  await connectClaude();
  await storeMcpSecret();
  const parent = await newSession();
  const child = await spawnChild(parent, SPAWN_PROMPT);

  await expect
    .poll(async () => (await sessions()).find((session) => session.id === child)?.title, {
      timeout: 10_000,
    })
    .toMatch(/^Rotate .+ now$/);

  expect(spawnTitle(titleRequests[0]!)).toBe(true);
  expect((await sessions()).find((session) => session.id === child)?.title).not.toContain(
    MCP_SECRET,
  );
});

it("keeps a spawned session's first line when every title call fails", async () => {
  const titleRequests = titledModel(() =>
    Response.json(
      { type: "error", error: { type: "invalid_request_error", message: "No titles today" } },
      { status: 400 },
    ),
  );

  await connectClaude();
  const parent = await newSession();
  const child = await spawnChild(parent, SPAWN_PROMPT);

  // The spawn-time title and the automatic one after the first run, each tried once.
  await expect.poll(() => titleRequests.length, { timeout: 10_000 }).toBe(2);
  await settle();

  const listed = (await sessions()).find((session) => session.id === child);
  expect(listed?.running).toBe(false);
  // The first line, as session-list.ts shows an untitled session.
  expect(listed?.title).toBe(SPAWN_PROMPT.split("\n")[0]?.slice(0, 80));
});

it("waits for a slow spawn title instead of calling the model again after a quick first run", async () => {
  const titleRequests: ClaudeRequest[] = [];
  let released = false;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (!request.url.includes("/v1/messages")) return new Response("{}");

    const body = await request.json<ClaudeRequest>();

    if (text(body).includes("short title")) {
      titleRequests.push(body);

      // The spawn-time title answers only after the child's first run has ended.
      while (!released) await new Promise((resolve) => setTimeout(resolve, 20));

      return claude({ text: "Open chat links in new tabs" });
    }

    return claude({ text: "Done" });
  });

  await connectClaude();
  const parent = await newSession();
  const child = await spawnChild(parent, SPAWN_PROMPT);

  await expect.poll(() => titleRequests.length, { timeout: 10_000 }).toBe(1);
  await expect
    .poll(
      async () => {
        const session = (await sessions()).find((session) => session.id === child);

        return session?.status !== undefined && !session.running;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  await settle();

  released = true;
  await expect
    .poll(async () => (await sessions()).find((session) => session.id === child)?.title, {
      timeout: 10_000,
    })
    .toBe("Open chat links in new tabs");
  await settle();

  expect(titleRequests.map(spawnTitle)).toEqual([true]);
});
