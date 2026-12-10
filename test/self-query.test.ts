import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { configure, type ConversationId } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Live, Snapshot } from "../src/transcript";
import { SlackThreads } from "../src/slack-inbox";
import { GitHubThreads } from "../src/github-inbox";
import { AutomationRunDoc } from "../src/automations";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { homeKey } from "../src/session-home";
import { sessionObjectName, type PublicSessionId } from "../src/session-id";
import { asPublicId } from "./session-id";
import { PUBLIC_WRITE_RULE } from "../src/repository-privacy";
import { boundWindow } from "../src/self-query";

const claudeToken = `sk-ant-oat01-${"a".repeat(40)}`;
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type CodexOutput =
  | {
      type: "message";
      id: string;
      role: "assistant";
      status: "completed";
      content: { type: "output_text"; text: string; annotations: never[] }[];
    }
  | { type: "function_call"; id: string; call_id: string; name: string; arguments: string };

function sse(item: CodexOutput) {
  const events = [
    { type: "response.created", response: { id: "resp_test", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

const answer = (text: string) =>
  sse({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });

const call = (args: Record<string, string | number | boolean>) =>
  sse({
    type: "function_call",
    id: `fc_${crypto.randomUUID()}`,
    call_id: `call_${crypto.randomUUID()}`,
    name: "dolly",
    arguments: JSON.stringify(args),
  });

/**
 * Model responses in order, plus Claude's usage endpoint for live refreshes. Title requests get an
 * unusable answer, so sessions keep their first-line titles and `query` can find them by prompt.
 */
function model(responses: Array<() => Response>, title = "") {
  const usageFetches: string[] = [];

  mockFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("/api/oauth/usage")) {
      usageFetches.push(url);

      return Response.json({ five_hour: { utilization: 42, resets_at: null } });
    }

    const next = responses.shift();

    if (!next) throw new Error(`Unexpected model request ${url}`);

    return next();
  }, title);

  return { usageFetches };
}

async function session(repository?: string) {
  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    ...(repository && { body: JSON.stringify({ workspace: { repository, ref: "main" } }) }),
  });

  return (await created.json<{ id: string }>()).id;
}

const owner = () => env.AGENT.getByName("owner");

/** A `dolly` call whose arguments are read when the model asks, so they can use earlier results. */
const dolly = (args: () => Record<string, string | number | boolean>) => () =>
  sse({
    type: "function_call",
    id: `fc_${crypto.randomUUID()}`,
    call_id: `call_${crypto.randomUUID()}`,
    name: "dolly",
    arguments: JSON.stringify(args()),
  });

/** GitHub's visibility of each repository, as `repositoryVisibilities` would answer: no live call. */
async function visibilities(known: Record<string, "public" | "private" | "internal">) {
  await runInDurableObject(owner(), (agent) => {
    agent["repositoryVisibilities"] = async (names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, known[name] ?? "unknown"]));
  });
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));

async function snapshot(id: string) {
  return decode(await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text());
}

/** Send a prompt and wait for the run to settle with an answer. */
async function run(id: string, content: string) {
  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);
  await settled(id);
}

/** Wait until a session's run has ended with an answer. */
async function settled(id: string) {
  await expect
    .poll(
      async () => {
        const current = await snapshot(id);

        const live = Option.getOrUndefined(
          Schema.decodeUnknownOption(Live)(current.docs["pi.live"]),
        );

        return (
          live !== undefined &&
          live.run === undefined &&
          current.entries.some((entry) => entry.model?.some((m) => m.role === "assistant"))
        );
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

/** Spawn a task under `parent` through the children API, as spawn_task does. */
async function spawn(parent: string, content: string, mode?: string): Promise<PublicSessionId> {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID(), ...(mode && { mode }) }),
  });

  expect(response.status).toBe(202);

  // The spawn's answer is the public id `owner` minted (session-id.ts is the boundary), so tests
  // that derive an object name or a home key from it do not need a cast.
  return asPublicId((await response.json<{ id: string }>()).id);
}

const Reply = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

/** The part of a read_session answer a window is checked on: its messages' entry ids and cursors. */
const ReadWindow = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ entry: Schema.Number, role: Schema.String })),
  nextBefore: Schema.optional(Schema.Number),
  nextAfter: Schema.optional(Schema.Number),
});

const entriesOf = (read: typeof Reply.Type) =>
  Schema.decodeUnknownSync(ReadWindow)(read).messages.map((message) => message.entry);

/** The `dolly` tool results of a session, in order. */
async function dollyResults(id: string) {
  return (await snapshot(id)).entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((message) =>
      message.role === "toolResult" &&
      message.toolName === "dolly" &&
      Array.isArray(message.content)
        ? message.content.flatMap((block) =>
            block.text ? [Schema.decodeUnknownSync(Reply)(block.text)] : [],
          )
        : [],
    ),
  );
}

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
    // ChatGPT reports no limits to connected apps; Claude's stand in for a provider that does.
    await state.storage.put("credential:anthropic", { type: "api_key", key: claudeToken });
    await state.storage.put("usage:anthropic", {
      providerId: "anthropic",
      windows: [{ label: "5h", usedPercent: 30, resetsAt: Date.now() + 3_600_000 }],
      observedAt: Date.now(),
      source: "headers",
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("reports subscription usage and rate-limits live refreshes", async () => {
  const { usageFetches } = model([
    () => call({ action: "usage" }),
    () => call({ action: "usage", refresh: true }),
    () => call({ action: "usage", refresh: true }),
    () => answer("Usage checked"),
  ]);

  const id = await session();
  await run(id, "How much Claude do I have left?");
  const [stored, refreshed, cooled] = await dollyResults(id);

  expect(stored).toMatchObject({
    ok: true,
    providers: [
      { provider: "openai", connected: true, limits: [] },
      {
        provider: "anthropic",
        connected: true,
        source: "headers",
        limits: [{ name: "5h", usedPercent: 30, remainingPercent: 70 }],
      },
      { provider: "opencode-go", connected: false, limits: [] },
    ],
  });
  expect(refreshed).toMatchObject({
    ok: true,
    providers: [
      { provider: "openai", connected: true, limits: [] },
      { provider: "anthropic", source: "live", limits: [{ name: "5h", usedPercent: 42 }] },
      { provider: "opencode-go", connected: false, limits: [] },
    ],
  });
  expect(refreshed).not.toHaveProperty("refreshSkipped");
  expect(cooled).toMatchObject({ ok: true, refreshSkipped: expect.stringContaining("5 minutes") });
  expect(usageFetches).toHaveLength(1);
  expect(JSON.stringify([stored, refreshed, cooled])).not.toContain(access);
  expect(JSON.stringify([stored, refreshed, cooled])).not.toContain(claudeToken);
});

it("lists and reads other web sessions, redacting credentials", async () => {
  // A token only the reverted Codex sign-in would have issued. Nothing reads it as a provider, but
  // it sits in storage, so a transcript written before it is stored must still come back redacted.
  const retiredCodex = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-retired-codex" }, exp: 9_999_999_999 }))}.signature`;

  model([
    () => answer("Alpha migration finished"),
    () => call({ action: "list_sessions", query: "ALPHA" }),
    () => call({ action: "read_session", session: alpha, limit: 5 }),
    () => call({ action: "read_session", session: "no-such-session" }),
    () => answer("Done"),
  ]);

  const alpha = await session();
  await run(alpha, `Alpha migration, token ${access} and ${retiredCodex}`);
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai-codex", {
      type: "oauth",
      access: retiredCodex,
      refresh: "retired-codex-refresh",
      expires: Date.now() + 3_600_000,
      signIn: "codex",
      accountId: "acct-retired-codex",
    });
  });
  const reader = await session();
  await run(reader, "Summarize the migration work");
  const [listed, read, missing] = await dollyResults(reader);

  expect(listed).toMatchObject({
    ok: true,
    status: "active",
    total: 1,
    sessions: [{ id: alpha, running: false, archived: false }],
  });
  // Titles are cut at 80 characters; the credential must be redacted, not truncated.
  expect(listed).toMatchObject({
    sessions: [{ title: expect.stringContaining("Alpha migration, token [redacted]") }],
  });
  expect(read).toMatchObject({
    ok: true,
    session: { id: alpha },
    messages: [
      { role: "user", text: expect.stringContaining("Alpha migration") },
      { role: "assistant", text: "Alpha migration finished" },
    ],
  });
  expect(JSON.stringify([listed, read])).not.toContain(access.slice(0, 20));
  // The retired Codex token was written before it was stored, so this is redaction at read time.
  expect(JSON.stringify([listed, read])).not.toContain(retiredCodex.slice(0, 20));
  expect(read).toMatchObject({
    messages: [
      { role: "user", text: expect.stringContaining("token [redacted] and [redacted]") },
      { role: "assistant", text: "Alpha migration finished" },
    ],
  });
  expect(missing).toMatchObject({ ok: false, error: expect.stringContaining("no-such-session") });
});

it("lists orchestrators by their area, however many newer sessions there are", async () => {
  // sessions() creates the chief of staff on first use. Open the list before this test's sessions,
  // so the newest session is the orchestrator's work session and not a freshly created chief.
  expect((await SELF.fetch("https://worker/api/sessions", { headers })).status).toBe(200);

  model([
    () => answer("On it"),
    () => call({ action: "list_sessions", limit: 1 }),
    () => call({ action: "list_sessions", orchestrator: true, limit: 1 }),
    () => answer("Done"),
  ]);

  const started = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true }),
  });

  expect(started.status).toBe(201);
  const lead = (await started.json<{ id: string }>()).id;
  await run(lead, "Own the public API in api/\nStart with pagination.");

  // The owner renames it: the title changes, its area doesn't.
  const renamed = await SELF.fetch(`https://worker/api/sessions/${lead}/title`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ title: "Ada" }),
  });

  expect(renamed.status).toBe(200);

  const work = await session();
  await run(work, "Who owns the API?");
  const [newest, orchestrators] = await dollyResults(work);

  // The newer session fills the limit and hides the orchestrator; the filter applies first.
  expect(newest).toMatchObject({ sessions: [{ id: work }] });
  expect(newest).toMatchObject({
    sessions: [expect.not.objectContaining({ area: expect.anything() })],
  });

  expect(orchestrators).toMatchObject({
    ok: true,
    total: 1,
    sessions: [{ id: lead, title: "Ada", orchestrator: true, area: "Own the public API in api/" }],
  });

  // Other sessions carry no flag.
  const { sessions } = Schema.decodeUnknownSync(
    Schema.Struct({
      sessions: Schema.Array(
        Schema.Struct({ id: Schema.String, orchestrator: Schema.optional(Schema.Boolean) }),
      ),
    }),
  )(newest);

  expect(sessions.find((entry) => entry.id === work)).not.toHaveProperty("orchestrator");
});

it("lists the owner's work by default and titles reviews by pull request", async () => {
  model([
    () => answer("Shipped"),
    () => answer("Child answered"),
    () => answer("Child answered"),
    () => call({ action: "list_sessions" }),
    () => call({ action: "list_sessions", kind: "review" }),
    () => call({ action: "list_sessions", kind: "all" }),
    () => answer("Done"),
  ]);

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ workspace: { repository: "octocat/project", ref: "main" } }),
  });

  const work = (await created.json<{ id: string }>()).id;
  await run(work, "Ship the onboarding flow");
  const review = await session();
  const nightly = await session();

  // As github-inbox.ts admits an automatic review and automations.ts starts a run.
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const reviewId = (await state.storage.get<ConversationId>(`session:${review}`))!;
    const nightlyId = (await state.storage.get<ConversationId>(`session:${nightly}`))!;

    await agent["harness"].commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, reviewId)).config = workspaceConfig(
        { repository: "octo/app", ref: "refs/pull/12/head" },
        String(reviewId),
        { readOnly: true },
      );
      (await tx.doc(GitHubThreads)).threads["review:octo/app#12@abcdef1234567"] = {
        id: reviewId,
        events: {},
      };
      (await tx.doc(AutomationRunDoc, nightlyId)).run = {
        automationId: "nightly",
        name: "Nightly dependency check",
        trigger: "schedule",
        mcpServers: [],
      };
    }, BACKGROUND_CONTEXT);
  });

  // A read-only ask task is still the owner's work; an automation's worker inherits its run.
  const asked = await spawn(work, "Check the migration", "ask");
  const worker = await spawn(nightly, "Bump the lockfile");
  await settled(asked);
  await settled(worker);

  const reader = await session();
  await run(reader, "Who is working on what?");
  const [listed, reviews, everything] = await dollyResults(reader);

  // The reader itself is work too, and is listed while it runs.
  expect(listed).toMatchObject({ ok: true, kind: "work", hidden: { review: 1, automation: 2 } });
  expect(listed).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({ id: work, kind: "work", title: "Ship the onboarding flow" }),
      expect.objectContaining({ id: asked, kind: "work", parentId: work }),
    ]),
  });

  // Compare whole ids: a spawned session's short numeric id can occur inside another's UUID.
  for (const id of [review, nightly, worker])
    expect(listed).toMatchObject({
      sessions: expect.not.arrayContaining([expect.objectContaining({ id })]),
    });

  expect(reviews).toMatchObject({
    ok: true,
    kind: "review",
    total: 1,
    sessions: [{ id: review, kind: "review", title: "Review octo/app#12 at abcdef1" }],
  });

  expect(everything).toMatchObject({ ok: true, kind: "all" });
  // Earlier tests' sessions are listed too, so check the four this one made.
  expect(everything).toMatchObject({
    sessions: expect.arrayContaining(
      [work, review, nightly, reader, asked, worker].map((id) => expect.objectContaining({ id })),
    ),
  });
  expect(everything).not.toHaveProperty("hidden");
  expect(everything).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({
        id: nightly,
        kind: "automation",
        automation: "Nightly dependency check",
      }),
      expect.objectContaining({ id: worker, kind: "automation", parentId: nightly }),
    ]),
  });
});

it("withholds session history from conversations started in a Slack thread", async () => {
  model([
    () => call({ action: "list_sessions" }),
    () => call({ action: "read_session", session: "anything" }),
    () => call({ action: "usage" }),
    () => answer("Done"),
  ]);

  const id = await session();

  // Mark this conversation as a Slack intake thread, as slack-inbox.ts does on creation.
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(SlackThreads);
      threads.threads["C1:1.0"] = { id: conversationId, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  await run(id, "List my sessions");
  const [listed, read, usage] = await dollyResults(id);

  expect(listed).toMatchObject({ ok: false, error: expect.stringContaining("Slack") });
  expect(read).toMatchObject({ ok: false, error: expect.stringContaining("Slack") });
  expect(usage).toMatchObject({ ok: true });
});

it("adds the dolly tool to existing sessions' explicit tool lists", async () => {
  const id = await session();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
    await agent["harness"].commit(
      (tx) => configure(tx, conversationId, { tools: [] }),
      BACKGROUND_CONTEXT,
    );
    await state.storage.delete("migration:dolly-tool");
  });
  await abortAllDurableObjects();
  await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const conversation = (await agent["harness"].conversation(conversationId, BACKGROUND_CONTEXT))!;
    expect((await conversation.agent(BACKGROUND_CONTEXT)).tools.map((tool) => tool.name)).toEqual([
      "dolly",
    ]);
    expect(await state.storage.get("migration:dolly-tool")).toBe(true);
  });
});

/** A model response calling any one of the session's tools. */
const callTool = (name: string, args: Record<string, string | number | boolean>) =>
  sse({
    type: "function_call",
    id: `fc_${crypto.randomUUID()}`,
    call_id: `call_${crypto.randomUUID()}`,
    name,
    arguments: JSON.stringify(args),
  });

/** A session's saved status, once the run that just ended has recorded it. */
async function statusOf(id: string) {
  let status: { text: string; waitingOn: string; at: number } | undefined;

  await expect
    .poll(
      async () => {
        const listed = await SELF.fetch("https://worker/api/sessions", { headers });
        const sessions = await listed.json<{ id: string; status?: typeof status }[]>();
        status = sessions.find((session) => session.id === id)?.status;

        return status !== undefined;
      },
      { timeout: 10_000 },
    )
    .toBe(true);

  return status!;
}

it("lists where each session's latest run left it, redacted, and what it waits on", async () => {
  model([
    () =>
      answer(
        `Migrated the billing tables with token ${access}. Next I would backfill the invoices, once you say so.`,
      ),
    () => callTool("schedule_prompt", { prompt: "Check the backfill finished", in_minutes: 60 }),
    () => answer("Scheduled a check on the backfill in an hour.\nNothing else to do until then."),
    () => call({ action: "list_sessions" }),
    () => answer("Done"),
  ]);

  const idle = await session();
  await run(idle, "Migrate the billing tables");
  const scheduled = await session();
  await run(scheduled, "Check on the backfill later");

  // Saved when each run ends, outside the run itself.
  expect(await statusOf(idle)).toMatchObject({
    text: "Migrated the billing tables with token [redacted].",
    waitingOn: "owner",
  });
  expect(await statusOf(scheduled)).toMatchObject({
    text: "Scheduled a check on the backfill in an hour.",
    waitingOn: "schedule",
  });

  const reader = await session();
  await run(reader, "Who is waiting on me?");
  const [listed] = await dollyResults(reader);

  expect(listed).toMatchObject({
    ok: true,
    sessions: expect.arrayContaining([
      expect.objectContaining({
        id: idle,
        running: false,
        status: {
          text: "Migrated the billing tables with token [redacted].",
          waitingOn: "owner",
          at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        },
      }),
      expect.objectContaining({
        id: scheduled,
        status: expect.objectContaining({ waitingOn: "schedule" }),
      }),
    ]),
    notes: expect.arrayContaining([expect.stringContaining("waitingOn")]),
  });
  expect(JSON.stringify(listed)).not.toContain(access.slice(0, 20));
});

it("reads a hosted worker's transcript through its own object, and answers its own dolly calls", async () => {
  const publicRepo = "example-org/open-site";
  // A stored MCP header value: `owner`'s redaction list is its credentials *and* its MCP secrets
  // (`titleSecrets`), and a session object borrows that list over RPC rather than reading any MCP
  // storage of its own.
  const mcpSecret = "mcp-header-secret-123456";

  const ids = { parent: "", hosted: "", other: "" };
  // The worker's own object numbers its entries; only its transcript can say which id is which.
  const at = { first: 0, second: 0, last: 0 };

  model([
    // Its first run comes back with the credential and the MCP header secret, so a transcript
    // served from its object has to be redacted on the way out as a local one is.
    () => answer(`Hosted child finished with token ${access} and ${mcpSecret}`),
    () => answer("Hosted child two done"),
    // Its second run asks the `dolly` tool, which is `owner`'s to answer: itself, the list, a
    // session that lives in `owner`, and another session hosted in its own object.
    dolly(() => ({ action: "read_session", session: ids.hosted })),
    dolly(() => ({ action: "list_sessions" })),
    dolly(() => ({ action: "read_session", session: ids.parent })),
    dolly(() => ({ action: "read_session", session: ids.other })),
    () => answer("Read them"),
    // A reader in the same public repository reads the hosted transcript five ways: the whole of
    // it, the newest entry, a window before an entry, one after an entry, and around an entry.
    dolly(() => ({ action: "read_session", session: ids.hosted, full: true, limit: 50 })),
    dolly(() => ({ action: "read_session", session: ids.hosted, limit: 1 })),
    dolly(() => ({ action: "read_session", session: ids.hosted, before: at.second, limit: 5 })),
    dolly(() => ({ action: "read_session", session: ids.hosted, after: at.first, limit: 1 })),
    dolly(() => ({
      action: "read_session",
      session: ids.hosted,
      around: at.first,
      limit: 3,
      maxChars: 100,
    })),
    // A local session reads as it always did: the same page note, no unavailable transcript.
    dolly(() => ({ action: "read_session", session: ids.parent })),
    () => answer("Read the hosted transcript"),
  ]);

  // GitHub is not contacted: the reader works in a public repository and `repositoryVisibilities`
  // answers for it, so the private note is decided from what `owner` actually holds.
  await visibilities({ [publicRepo]: "public" });

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("mcp:servers", {
      plain: {
        type: "http",
        id: "plain-1",
        url: "http://plain.example/mcp",
        headers: { Authorization: mcpSecret },
      },
    });
  });

  const parent = await session(publicRepo);

  await runInDurableObject(owner(), (agent) => agent.setSessionObjects(true));

  const hosted = await spawn(parent, "Do the hosted thing");
  const other = await spawn(parent, "Do the other hosted thing");

  ids.parent = parent;
  ids.hosted = hosted;
  ids.other = other;
  await settled(hosted);
  await settled(other);

  // `owner` finds a session it does not host through the row it pushes: wait for it, as the list
  // path does.
  for (const id of [hosted, other])
    await expect
      .poll(async () => (await owner().remoteFact(id))?.publicId, { timeout: 15_000 })
      .toBe(id);

  await run(hosted, "Look at your own transcript");

  const entries = (await snapshot(hosted)).entries;

  at.first = Number(entries[0].id);
  at.second = Number(entries[1].id);
  at.last = Number(entries.at(-1)!.id);

  const reader = await session(publicRepo);
  await run(reader, "What did the hosted worker say?");

  const [selfRead, listed, parentRead, hostedRead] = await dollyResults(hosted);

  // A session object cannot answer this itself: `owner` answered it, and the read of its own
  // transcript came back from its own object through that same answer.
  expect(selfRead).toMatchObject({
    ok: true,
    session: { id: hosted },
    messages: expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        text: expect.stringContaining("Do the hosted thing"),
      }),
    ]),
  });
  // Its transcript is redacted on the way out of its own object. Its title is the row it pushed,
  // served as `list_sessions` already serves it; this read adds nothing to that row.
  expect(JSON.stringify(selfRead.messages)).not.toContain(access.slice(0, 20));
  expect(listed).toMatchObject({
    ok: true,
    sessions: expect.arrayContaining([expect.objectContaining({ id: hosted })]),
  });
  // A session in `owner` is served from `owner`, for a caller hosted elsewhere.
  expect(parentRead).toMatchObject({ ok: true, session: { id: parent }, messages: [] });
  // A hosted session reading another hosted session: `owner` finds it by its pushed row and reads
  // its transcript from the object that hosts it.
  expect(hostedRead).toMatchObject({
    ok: true,
    session: { id: other },
    messages: expect.arrayContaining([
      expect.objectContaining({ role: "assistant", text: "Hosted child two done" }),
    ]),
  });

  const [whole, newest, before, after, around, local] = await dollyResults(reader);

  // The whole transcript, from the object hosting it: the pushed row is its metadata, the user's
  // prompt carries only a redacted credential, and `full` brings the tool calls' arguments.
  expect(whole).toMatchObject({
    ok: true,
    session: { id: hosted, repository: publicRepo },
    privateSession: expect.stringContaining(PUBLIC_WRITE_RULE),
    notes: expect.arrayContaining([expect.stringContaining("numbers its entries itself")]),
    messages: expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        text: expect.stringContaining("Do the hosted thing"),
      }),
      expect.objectContaining({
        role: "assistant",
        text: "Hosted child finished with token [redacted] and [redacted]",
      }),
      expect.objectContaining({
        toolCalls: expect.arrayContaining([
          expect.objectContaining({
            tool: "dolly",
            arguments: expect.stringContaining("read_session"),
          }),
        ]),
      }),
    ]),
  });
  expect(whole).not.toHaveProperty("transcriptUnavailable");
  expect(JSON.stringify(whole.messages)).not.toContain(access.slice(0, 20));
  // `owner`'s stored MCP secret is in the list a session object borrows: it is redacted there too.
  expect(JSON.stringify(whole.messages)).not.toContain(mcpSecret);

  // limit: the newest entry alone, and where the older ones pick up.
  expect(newest).toMatchObject({ ok: true, olderMessagesOmitted: true, nextBefore: at.last });
  expect(entriesOf(newest)).toEqual([at.last]);

  // before: everything older than that entry, and the cursor back to what came next.
  expect(entriesOf(before).every((entry) => entry < at.second)).toBe(true);
  expect(entriesOf(before).length).toBeGreaterThan(0);
  expect(before).toMatchObject({ nextAfter: entriesOf(before).at(-1) });

  // after: the next message the window can show after the entry named, and nothing before it.
  expect(entriesOf(after)).toHaveLength(1);
  expect(entriesOf(after)[0]).toBeGreaterThan(at.first);
  expect(after).toMatchObject({ nextAfter: entriesOf(after)[0] });

  // around: the anchor is in the window, and maxChars clips its text rather than dropping it.
  expect(entriesOf(around)).toContain(at.first);
  expect(JSON.stringify(around)).toContain("more characters]");

  // A session that lives in `owner` still reads exactly as it did: its own page note
  // (`around` from search_sessions) and no unavailable transcript.
  expect(local).toMatchObject({
    ok: true,
    session: { id: parent },
    notes: expect.arrayContaining([
      expect.stringContaining("around: an entry id (from search_sessions)"),
    ]),
  });
  expect(local).not.toHaveProperty("transcriptUnavailable");
}, 90_000);

it("bounds what a hosted read crosses, and refuses a home that names another object", async () => {
  const ids = { hosted: "", other: "" };
  // One message far bigger than the answer it may produce: it must be cut where it is read.
  const oversized = `Oversized answer ${"x".repeat(1_200_000)}`;
  // What one message loses at the default maxChars (2 000): the count the answer must report.
  const omitted = oversized.length - 2_000;

  model([
    () => answer(oversized),
    () => answer("Other hosted answer"),
    dolly(() => ({ action: "read_session", session: ids.hosted, limit: 1, full: true })),
    () => answer("Read it"),
    dolly(() => ({ action: "read_session", session: ids.hosted, limit: 1, full: true })),
    () => answer("Read it again"),
  ]);

  const parent = await session();

  await runInDurableObject(owner(), (agent) => agent.setSessionObjects(true));

  const hosted = await spawn(parent, "Do the hosted thing");
  const other = await spawn(parent, "Do the other hosted thing");

  ids.hosted = hosted;
  ids.other = other;
  await settled(hosted);
  await settled(other);

  for (const id of [hosted, other])
    await expect
      .poll(async () => (await owner().remoteFact(id))?.publicId, { timeout: 15_000 })
      .toBe(id);

  // What crosses the RPC: the window, clipped here to what an answer can show (`maxChars` per
  // message, `maxTotalChars` in all), not the 1.2 MB message the transcript holds.
  const wire = JSON.stringify(
    await env.AGENT.getByName(sessionObjectName(hosted)).readTranscriptTail({
      limit: 50,
      full: true,
      maxChars: 2_000,
      maxTotalChars: 40_000,
    }),
  );

  expect(wire.length).toBeLessThan(45_000);
  expect(wire.length).toBeLessThan(oversized.length / 20);
  expect(wire).toContain("more characters]");

  // A caller that names no limits gets the answer's own defaults: the object bounds itself.
  const unlimited = JSON.stringify(
    await env.AGENT.getByName(sessionObjectName(hosted)).readTranscriptTail({
      limit: 50,
      full: true,
    }),
  );

  expect(unlimited.length).toBeLessThan(45_000);
  expect(unlimited).toContain(`[${omitted} more characters]`);

  const reader = await session();
  await run(reader, "Read the huge one");
  const [bounded] = await dollyResults(reader);

  expect(bounded).toMatchObject({ ok: true, session: { id: hosted } });
  expect(JSON.stringify(bounded.messages).length).toBeLessThan(45_000);
  // The count the object cut by, not the few characters of its own marker a second pass would eat.
  expect(JSON.stringify(bounded)).toContain(`[${omitted} more characters]`);
  expect(JSON.stringify(bounded).match(/more characters\]/g)).toHaveLength(1);

  // A recorded home that names another session's object is never read through: the answer stays
  // what `owner` holds, rather than serving the other session's transcript.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(homeKey(hosted), sessionObjectName(other));
  });

  await run(reader, "Read the huge one again");
  const [, unavailable] = await dollyResults(reader);

  expect(unavailable).toMatchObject({
    ok: true,
    session: { id: hosted },
    messages: [],
    transcriptUnavailable: expect.stringContaining("did not answer"),
  });
  expect(JSON.stringify(unavailable)).not.toContain("Other hosted answer");
}, 90_000);

it("fits one large entry in the window, escaped size and all", async () => {
  // Two tool calls whose arguments are CSV with line breaks: serializing them escapes every
  // newline, so an even share of the 40 KB budget still overflows it. An entry that overflows here
  // would be clipped a second time downstream, and its own marker would be cut.
  const csv = `id,name\n${"1,example\n".repeat(1_995)}`;
  const limits = { maxChars: 20_000, maxTotalChars: 40_000, around: undefined, after: undefined };

  const bounded = boundWindow(
    {
      messages: [
        {
          entry: 7,
          role: "assistant",
          toolCalls: [
            { tool: "write_file", arguments: csv },
            { tool: "write_file", arguments: csv },
          ],
        },
      ],
      more: false,
      newer: false,
    },
    limits,
  );

  const serialized = JSON.stringify(bounded.messages);

  // It fits, because the fit was measured on the serialized window rather than estimated.
  expect(serialized.length).toBeLessThanOrEqual(40_000);
  expect(bounded.bounded).toBe(true);

  // Each argument carries exactly one marker, counting what it actually lost.
  const marker = /\u2026 \[(\d+) more characters\]$/;

  for (const call of bounded.messages[0].toolCalls ?? []) {
    const found = call.arguments.match(marker);

    expect(call.arguments.match(/more characters\]/g)).toHaveLength(1);
    expect(Number(found?.[1])).toBe(
      csv.length - (call.arguments.length - (found?.[0].length ?? 0)),
    );
  }

  // And the answer's own pass leaves it alone: the same window, not a re-clipped one.
  expect(boundWindow(bounded, limits)).toBe(bounded);
});

it("bounds a window that claims to be bounded but is not", async () => {
  // What a peer that sets the flag without doing the work would return. `owner` measures the
  // messages before trusting it, so the answer is still bounded, and the marker is counted once.
  const oversized = "y".repeat(200_000);

  const bounded = boundWindow(
    {
      messages: [{ entry: 1, role: "assistant", text: oversized }],
      more: false,
      newer: false,
      bounded: true,
    },
    { maxChars: 2_000, maxTotalChars: 40_000, around: undefined, after: undefined },
  );

  expect(JSON.stringify(bounded.messages).length).toBeLessThan(45_000);
  expect(JSON.stringify(bounded.messages)).toContain(
    `[${oversized.length - 2_000} more characters]`,
  );
});

it("warns a hosted worker that reads private text from a public checkout", async () => {
  const publicRepo = "example-org/open-site";
  const privateRepo = "example-org/secret-app";

  const ids = { other: "" };

  model([
    // The session it reads first says something of its own.
    () => answer("Private work done"),
    () => answer("Hosted child done"),
    // The worker reads a session in the private repository while its own checkout is that private
    // repository: nothing to warn about.
    dolly(() => ({ action: "read_session", session: ids.other })),
    () => answer("Read the private session"),
    // The same read after it switched to an attached public checkout: the warning is the caller's
    // *active* checkout, not the primary one its sidebar row carries.
    dolly(() => ({ action: "read_session", session: ids.other })),
    () => answer("Read it again"),
  ]);

  await visibilities({ [publicRepo]: "public", [privateRepo]: "private" });

  // A session in the private repository with something to read.
  const other = await session(privateRepo);
  ids.other = other;
  await run(other, "Do the private work");

  const parent = await session(privateRepo);

  await runInDurableObject(owner(), (agent) => agent.setSessionObjects(true));

  // It shares its parent's private checkout, so its primary repository is the private one.
  const hosted = await spawn(parent, "Do the hosted thing");

  await settled(hosted);
  await expect
    .poll(async () => (await owner().remoteFact(hosted))?.row.repository, { timeout: 15_000 })
    .toBe(privateRepo);

  await run(hosted, "Read the private session");
  const [quiet] = await dollyResults(hosted);

  expect(quiet).toMatchObject({ ok: true, session: { id: other } });
  expect(quiet).not.toHaveProperty("privateSession");

  // Its own object switches to an attached public checkout, as the workspace tool does. The row it
  // pushed still names the private primary: only its own object knows where its work lands.
  await runInDurableObject(env.AGENT.getByName(sessionObjectName(hosted)), async (agent, state) => {
    const adopted = (await state.storage.get<{ conversation: ConversationId }>(
      "session-home:adopted",
    ))!;

    await agent["harness"].commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, adopted.conversation);

      workspace.attached = [
        workspaceConfig({ repository: publicRepo, ref: "main" }, String(adopted.conversation)),
      ];
      workspace.activeRepository = publicRepo;
    }, BACKGROUND_CONTEXT);
  });

  await run(hosted, "Read the private session again");
  const [, switched] = await dollyResults(hosted);

  expect(switched).toMatchObject({
    ok: true,
    session: { id: other },
    privateSession: expect.stringContaining(PUBLIC_WRITE_RULE),
  });
}, 90_000);

it("refuses a hosted worker whose parent started in a Slack thread", async () => {
  const ids = { parent: "" };

  model([
    () => answer("Hosted child done"),
    // Its second run asks the tool. Its parent's root is a Slack intake thread, so it inherits the
    // refusal a session in `owner` gets: `owner` reads its origin from its own records, never from
    // the caller.
    dolly(() => ({ action: "list_sessions" })),
    dolly(() => ({ action: "read_session", session: ids.parent })),
    () => answer("Tried"),
  ]);

  const parent = await session();

  ids.parent = parent;
  await runInDurableObject(owner(), (agent) => agent.setSessionObjects(true));

  const hosted = await spawn(parent, "Do the hosted thing");

  await settled(hosted);

  // Mark the parent's conversation as a Slack intake thread, as slack-inbox.ts does on creation.
  await runInDurableObject(owner(), async (agent, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${parent}`))!;

    await agent["harness"].commit(async (tx) => {
      (await tx.doc(SlackThreads)).threads["C1:1.0"] = { id: conversationId, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  await run(hosted, "List my sessions");
  const [listed, read] = await dollyResults(hosted);

  expect(listed).toMatchObject({ ok: false, error: expect.stringContaining("Slack") });
  expect(read).toMatchObject({ ok: false, error: expect.stringContaining("Slack") });
}, 90_000);

it("reads a session hosted in its own object from its pushed facts, never as a number", async () => {
  // GitHub is not contacted: the reader is in a public repository and `repositoryVisibilities`
  // answers for it, so the privacy note is decided from what `owner` actually holds.
  const publicRepo = "example-org/open-site";
  const privateRepo = "example-org/secret-app";

  const ids = {
    local: "",
    alias: "",
    hostedPublic: "",
    hostedNothing: "",
    missing: crypto.randomUUID(),
  };

  model([
    () => answer("Local child done"),
    // The hosted worker's own `dolly` call, which `owner` answers: a read of an unknown id must
    // answer "No session" rather than turn the call into an error.
    dolly(() => ({ action: "read_session", session: ids.missing })),
    () => answer("Hosted child in the public repository done"),
    () => answer("Hosted child with no repository done"),
    dolly(() => ({ action: "read_session", session: ids.local })),
    dolly(() => ({ action: "read_session", session: ids.alias })),
    dolly(() => ({ action: "read_session", session: ids.hostedPublic })),
    dolly(() => ({ action: "read_session", session: ids.hostedNothing })),
    dolly(() => ({ action: "read_session", session: ids.missing })),
    dolly(() => ({ action: "search_sessions", query: "hosted", session: ids.hostedPublic })),
    dolly(() => ({ action: "search_sessions", query: "hosted", session: ids.missing })),
    dolly(() => ({ action: "list_sessions", kind: "all", limit: 50 })),
    () => answer("Read them"),
  ]);

  await visibilities({ [publicRepo]: "public" });

  // A local child first, while the setting is off: its id is a conversation id, as always.
  const parent = await session(publicRepo);
  const local = await spawn(parent, "Do the local thing");

  await settled(local);

  // The hosted worker shares its parent's checkout, so it inherits a private attachment while its
  // primary repository stays public: the row it pushes carries only that primary repository.
  await runInDurableObject(owner(), async (agent, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${parent}`))!;

    await agent["harness"].commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, conversationId);

      workspace.attached = [
        workspaceConfig({ repository: privateRepo, ref: "main" }, String(conversationId)),
      ];
    }, BACKGROUND_CONTEXT);
  });

  // From here every spawn lands in its own session object: one in the public repository, one
  // with no repository at all, whose pushed row cannot say its text is public.
  const parentWithoutRepository = await session();

  await runInDurableObject(owner(), (agent) => agent.setSessionObjects(true));

  const hostedPublic = await spawn(parent, "Do the hosted thing");

  await settled(hostedPublic);
  await expect
    .poll(
      async () => {
        const facts = await owner().remoteFact(hostedPublic);

        return { repository: facts?.row.repository, running: facts?.running };
      },
      { timeout: 15_000 },
    )
    .toEqual({ repository: publicRepo, running: false });

  const hostedNothing = await spawn(parentWithoutRepository, "Do the other hosted thing");

  await settled(hostedNothing);
  await expect
    .poll(
      async () => {
        const facts = await owner().remoteFact(hostedNothing);

        return { repository: facts?.row.repository, running: facts?.running };
      },
      { timeout: 15_000 },
    )
    .toEqual({ repository: "", running: false });

  ids.local = local;
  ids.alias = parent;
  ids.hostedPublic = hostedPublic;
  ids.hostedNothing = hostedNothing;

  const reader = await session(publicRepo);

  await run(reader, "What did the hosted sessions do?");

  const [
    localRead,
    aliasRead,
    hostedRead,
    hostedEmptyRead,
    missing,
    searched,
    searchedMissing,
    listed,
  ] = await dollyResults(reader);

  // A numeric conversation id and a UUID alias of a local session read as before.
  expect(localRead).toMatchObject({
    ok: true,
    session: { id: local },
    messages: expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        text: expect.stringContaining("Do the local thing"),
      }),
      expect.objectContaining({ role: "assistant", text: "Local child done" }),
    ]),
  });
  expect(aliasRead).toMatchObject({ ok: true, session: { id: parent }, messages: [] });
  expect(aliasRead).not.toHaveProperty("transcriptUnavailable");

  // A session hosted in its own object: its transcript, read from the object hosting it, with its
  // pushed row as the metadata. Its primary repository is public, but a private attachment can
  // reach it through its parent's checkout and the pushed row does not carry that attachment, so
  // it still reads as private here.
  expect(hostedRead).toMatchObject({
    ok: true,
    session: { id: hostedPublic, repository: publicRepo },
    messages: expect.arrayContaining([
      expect.objectContaining({
        role: "assistant",
        text: "Hosted child in the public repository done",
      }),
    ]),
    privateSession: expect.stringContaining(PUBLIC_WRITE_RULE),
  });
  expect(hostedRead).not.toHaveProperty("transcriptUnavailable");
  // A hosted session whose row names no repository is unknown too, so private.
  expect(hostedEmptyRead).toMatchObject({
    ok: true,
    session: { id: hostedNothing, repository: null },
    messages: expect.arrayContaining([
      expect.objectContaining({ role: "assistant", text: "Hosted child with no repository done" }),
    ]),
    privateSession: expect.stringContaining(PUBLIC_WRITE_RULE),
  });
  expect(hostedEmptyRead).not.toHaveProperty("transcriptUnavailable");

  // The hosted worker's own read of an unknown UUID stays "No session": its request is answered
  // by `owner`, and an id nothing knows is still no session.
  expect(await dollyResults(hostedPublic)).toMatchObject([
    { ok: false, error: expect.stringContaining(ids.missing) },
  ]);

  // A UUID that names nothing is still "no session", not "hosted".
  expect(missing).toMatchObject({ ok: false, error: expect.stringContaining(ids.missing) });

  // Searching inside a hosted session says its transcript is not here, rather than reading its
  // UUID as a number and answering that no session matched the filters.
  expect(searched).toMatchObject({
    ok: false,
    error: expect.stringContaining("runs in its own object"),
  });
  // A UUID that names nothing is searched as before: no session, not a hosted one.
  expect(searchedMissing).toMatchObject({
    ok: false,
    error: expect.stringContaining(ids.missing),
  });
  expect(searchedMissing).toMatchObject({
    error: expect.stringContaining("matches those filters"),
  });
  expect(JSON.stringify(searchedMissing)).not.toContain("runs in its own object");

  // The list already shows both hosted sessions from the rows they pushed, under their parent.
  expect(listed).toMatchObject({
    ok: true,
    sessions: expect.arrayContaining([
      expect.objectContaining({
        id: hostedPublic,
        repository: publicRepo,
        parentId: parent,
        kind: "work",
        running: false,
      }),
      expect.objectContaining({
        id: hostedNothing,
        repository: null,
        parentId: parentWithoutRepository,
      }),
    ]),
  });
}, 90_000);
