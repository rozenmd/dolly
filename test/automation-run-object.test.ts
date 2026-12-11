import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { asPublicId, sessionObjectNameOf } from "./session-id";
import { homeKey } from "../src/session-home";
import { sessionOriginKey, type SessionOriginRecord } from "../src/session-origin";
import { remoteFactsKey } from "../src/session-facts";
import { sessionDirKey } from "../src/session-directory";
import { recordRunSession } from "../src/automations";
import type { AutomationToolInput } from "../src/automation-tool";

/**
 * An automation's run in a session object of its own, behind `settings:session-objects`'s
 * `automation` switch (agent.ts's `startAutomationRun`, automations.ts's `admit`).
 *
 * What these prove, through the production paths (the real API, `owner` and the session objects, the
 * real alarm and Pi's durable documents), with only the model's HTTP answer faked:
 *
 * - a run by hand, a scheduled fire and a webhook delivery each become a session in an object of its
 *   own, whose row is recorded before anything is visible and settled from the end-of-turn facts the
 *   object already pushes;
 * - the keys this change adds to `owner` are exactly the ones every own-object session has, the
 *   open marker it keeps while a creation is in flight, and `publicId` on the run's own row;
 * - with the switch off nothing of the kind is written, and the creation's storage operations are
 *   exactly what a run hosted in `owner` always cost;
 * - a creation that dies after any of its steps is finished by a retry or `owner`'s own repair, never
 *   as a second session for one run;
 * - the MCP scope a run borrows is exactly its automation's, and a run spawns at the top of a tree
 *   of its own (depth 0) as a run `owner` hosts does.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a run's own model calls go through the fake provider. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_run",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_run", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_run",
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

/** The model: every request is recorded and answered by `reply`. */
function model(reply: (body: string) => Response | Promise<Response>) {
  const requests: string[] = [];

  mockFetch(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin !== "https://chatgpt.com" && url.origin !== "https://api.openai.com")
      throw new Error(`Unexpected request ${request.method} ${url.href}`);

    const body = await request.text();
    requests.push(body);

    return reply(body);
  });

  return requests;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const api = (path: string, method = "GET", body?: Json) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const owner = () => env.AGENT.getByName("owner");

/** The public id a run answered with, proven to be one rather than cast (session-id.ts). */
const publicIdOf = (sessionId: string) => asPublicId(sessionId);

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** Every key one object's own key-value storage holds. */
function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

/** The run history one automation reports, as the API shapes it. */
async function runsOf(id: string) {
  const response = await api(`/automations/${id}`);

  expect(response.status).toBe(200);

  const view = await response.json<{
    runs: { status: string; sessionId?: string; summary?: string; error?: string }[];
  }>();

  return view.runs;
}

async function create(body: { [key: string]: Json }) {
  const response = await api("/automations", "POST", body);

  expect(response.status).toBe(201);

  return await response.json<{ id: string; name: string }>();
}

/** The switch this change reads, and nothing else: the worker switch stays off. */
async function switchOn() {
  await owner().setSessionObjects(false, undefined, { automation: true });
}

/** Run an automation by hand, as Settings > Automations does; a repeat of `requestId` is a retry. */
async function runByHand(id: string, requestId = crypto.randomUUID()) {
  const response = await api(`/automations/${id}/run`, "POST", { requestId });
  const body = await response.json<{ sessionId?: string; duplicate?: boolean; error?: string }>();

  return { status: response.status, body, requestId };
}

const transcript = async (id: string) => (await api(`/sessions/${id}`)).text();

/** A list's own options, whose prefix is the key prefix the call reads. */
const ListOptions = Schema.Struct({ prefix: Schema.String });

/**
 * The keys one storage call names, from its first argument: a key, a list of keys, a list's prefix,
 * or a record written in one put (whose own keys are the storage keys).
 */
const KeysArgument = Schema.Union([
  Schema.String,
  Schema.Array(Schema.String),
  ListOptions,
  Schema.Record(Schema.String, Schema.Unknown),
]);

function keysOfCall(args: readonly unknown[]): string[] {
  const first = Option.getOrUndefined(Schema.decodeUnknownOption(KeysArgument)(args[0]));

  if (first === undefined) return [];

  if (Schema.is(Schema.String)(first)) return [first];

  if (Schema.is(ListOptions)(first)) return [first.prefix];

  return Array.isArray(first) ? first : Object.keys(first);
}

/** The runtime's key-value calls on `owner`'s storage, from here until the spies are restored. */
function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
    const prototype = Object.getPrototypeOf(state.storage);

    return {
      get: vi.spyOn(prototype, "get"),
      put: vi.spyOn(prototype, "put"),
      delete: vi.spyOn(prototype, "delete"),
      list: vi.spyOn(prototype, "list"),
    };
  });
}

beforeEach(async () => {
  await signIn();
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("creates a run by hand in an object of its own, records it on the row, and settles it from its facts", async () => {
  const requests = model(() => answer("Nothing stale today"));

  await switchOn();

  const automation = await create({ name: "Digest", prompt: "List stale pull requests" });

  const before = new Set(await keysOf("owner"));

  const { status, body, requestId } = await runByHand(automation.id);

  expect(status).toBe(202);

  const sessionId = body.sessionId;

  if (sessionId === undefined) throw new Error("the run answered no session");

  const publicId = publicIdOf(sessionId);

  // A 16-character own-object id: the one mint every session in its own object is created with.
  expect(sessionId).toHaveLength(16);
  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));

  // `owner`'s own record of where the session came from names the automation, not a conversation.
  expect(await stored<SessionOriginRecord>("owner", sessionOriginKey(publicId))).toEqual({
    kind: "automation",
    automationId: automation.id,
    at: expect.any(Number),
  });

  // The creation is finished: no open marker, and no `create:` claim of a kind this path does not
  // write (the run's own row is its claim).
  expect((await keysOf("owner")).filter((key) => key.startsWith("create"))).toEqual([]);

  // Nothing is visible before its creator recorded it: the row records the session the moment it
  // exists, before its first prompt is begun.
  await expect
    .poll(async () => (await runsOf(automation.id))[0])
    .toMatchObject({
      status: "succeeded",
      sessionId,
      summary: "Nothing stale today",
    });

  // Every key `owner` holds for this run is a record every own-object session has: the home and the
  // origin the creation writes, and the two the first push writes for any such session. No key of
  // any other kind, and nothing that outlives the session it describes.
  const added = (await keysOf("owner")).filter(
    (key) => !before.has(key) && key.includes(sessionId),
  );

  expect(added.sort()).toEqual(
    [
      homeKey(publicId),
      sessionOriginKey(publicId),
      remoteFactsKey(sessionId),
      sessionDirKey(publicId),
    ].sort(),
  );

  // The session is an ordinary session: named after its automation, its own automation run on the
  // row, and the prompt `owner` wrote for it in its transcript.
  const listed = (await owner().sessions()).find((row) => row.id === sessionId);

  expect(listed).toMatchObject({
    id: sessionId,
    title: "Digest",
    automationRun: { id: automation.id, name: "Digest" },
  });

  const text = await transcript(sessionId);

  expect(text).toContain("List stale pull requests");
  expect(text).toContain('[Automation \\"Digest\\", manual run at');
  expect(requests).toHaveLength(1);

  // A duplicate delivery answers the same session and starts nothing more.
  const again = await runByHand(automation.id, requestId);

  expect(again.status).toBe(202);
  expect(again.body).toMatchObject({ sessionId, duplicate: true });
  expect(await runsOf(automation.id)).toHaveLength(1);
  expect(requests).toHaveLength(1);
});

it("writes no new key of any kind for a run with the switch off, and costs it nothing", async () => {
  const requests = model(() => answer("Done"));

  // Off: the same run as before this change, with no own-object record of any kind.
  const automation = await create({ name: "Off", prompt: "Do the thing" });
  const { status, body } = await runByHand(automation.id);

  expect(status).toBe(202);
  expect(body.sessionId).toBeDefined();

  const keys = await keysOf("owner");

  expect(
    keys.filter((key) => key.startsWith("create-open:") || key.startsWith("session-origin:")),
  ).toEqual([]);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  // Its session is a conversation here, exactly as it always was.
  expect(await stored("owner", homeKey(body.sessionId!))).toBeUndefined();
  expect(requests).toHaveLength(1);
}, 40_000);

it("adds exactly one put and one delete to a run's creation, and lists nothing on the way", async () => {
  model(() => answer("Done"));

  await switchOn();

  const automation = await create({ name: "Cost", prompt: "Do the thing" });

  const spies = await countStorage();

  const { body } = await runByHand(automation.id);
  const sessionId = body.sessionId!;

  const seen = [
    ...spies.get.mock.calls.map((args) => ({ op: "get", args })),
    ...spies.put.mock.calls.map((args) => ({ op: "put", args })),
    ...spies.delete.mock.calls.map((args) => ({ op: "delete", args })),
    ...spies.list.mock.calls.map((args) => ({ op: "list", args })),
  ].map((call) => ({ op: call.op, keys: keysOfCall(call.args) }));

  const publicId = publicIdOf(sessionId);

  // The creation's one put: the four keys every own-object creation writes, in one storage call.
  const creation = seen.filter(
    (call) => call.op === "put" && call.keys.includes(homeKey(publicId)),
  );

  expect(creation).toHaveLength(1);
  expect(creation[0]?.keys).toEqual([
    homeKey(publicId),
    sessionOriginKey(publicId),
    `create-open:run:${automation.id}:${(creation[0]?.keys[2] ?? "").slice(`create-open:run:${automation.id}:`.length)}`,
    "homes:any",
  ]);

  // And the marker's one delete, once it is published.
  expect(
    seen.filter(
      (call) => call.op === "delete" && call.keys.some((key) => key.startsWith("create-open:run:")),
    ),
  ).toHaveLength(1);

  // No list anywhere near the creation's keys: the repair's prefix is only ever read by the alarm.
  expect(
    seen.filter(
      (call) => call.op === "list" && call.keys.some((key) => key.startsWith("create-open:")),
    ),
  ).toEqual([]);

  // With the switch off, the same run writes none of it: no `home:`, no `session-origin:`, no
  // marker, no delete — the added cost is exactly the two operations above, and nothing else.
  await owner().setSessionObjects(false, undefined, { automation: false });

  const plain = await create({ name: "Cost off", prompt: "Do the thing" });

  spies.get.mockClear();
  spies.put.mockClear();
  spies.delete.mockClear();
  spies.list.mockClear();

  await runByHand(plain.id);

  const cheap = [
    ...spies.put.mock.calls,
    ...spies.delete.mock.calls,
    ...spies.list.mock.calls,
    ...spies.get.mock.calls,
  ]
    .flatMap((args) => keysOfCall(args))
    .filter(
      (key) =>
        key.startsWith("home:") ||
        key.startsWith("session-origin:") ||
        key.startsWith("create-open:"),
    );

  expect(cheap).toEqual([]);
  expect(spies.put.mock.calls.length).toBeGreaterThan(0);
}, 40_000);

/** The claim a web creation stores, as the previous build's repair decodes it before finishing one. */
const PreviousWebClaim = Schema.Struct({
  publicId: Schema.String,
  model: Schema.String,
  createdAt: Schema.Number,
  workspaceId: Schema.String,
});

/**
 * The previous build's repair page, copied: one bounded list of the marker prefix, one batched read
 * of the values as claim keys, and a claim decoded with the shape a web creation stores. Copied
 * rather than imported on purpose — the point is what a build that predates this change does with a
 * marker it cannot read.
 */
async function previousRepairPage() {
  const page = await runInDurableObject(owner(), async (_, state) => {
    const open = await state.storage.list<string>({ prefix: "create-open:", limit: 8 });

    const recorded =
      open.size === 0 ? new Map<string, unknown>() : await state.storage.get([...open.values()]);

    const finished: string[] = [];

    for (const [marker, claimKey] of open) {
      // `claimedWebCreation` in the previous build: a value that is not a stored web claim (its
      // `publicId` and `model` strings, and the rest of the shape) is not a creation it can finish.
      const readable = Schema.is(PreviousWebClaim)(recorded.get(claimKey));

      if (!readable) continue;

      finished.push(marker);
    }

    return { open: [...open.keys()], finished };
  });

  return page;
}

it("leaves a run's open marker alone in the previous build's repair, and finishes it in this one", async () => {
  const requests = model(() => answer("Finished by the repair"));

  await switchOn();

  const automation = await create({ name: "Crash after the put", prompt: "Do the thing" });

  // A creation that dies right after the put: `finishAutomationRun` is where adopt, the row's
  // record, the first prompt and the publication happen, so throwing there leaves exactly the state
  // a crash between the put and the adoption does.
  const restore = await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    agent["finishAutomationRun"] = async () => {
      throw new Error("crash after the put");
    };

    return real;
  });

  expect(
    (await api(`/automations/${automation.id}/run`, "POST", { requestId: crypto.randomUUID() }))
      .status,
  ).toBe(502);

  await runInDurableObject(owner(), (agent) => {
    agent["finishAutomationRun"] = restore;
  });

  // The claim is committed and the session exists; nothing is published, and the row has no id yet.
  const runs = await runsOf(automation.id);

  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ status: "running" });
  expect(runs[0]?.sessionId).toBeUndefined();

  const open = (await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"));

  expect(open).toHaveLength(1);

  const previous = await previousRepairPage();

  // The previous build reads the marker, finds no claim under its value, and skips it without
  // writing, deleting or creating anything.
  expect(previous.open).toEqual(open);
  expect(previous.finished).toEqual([]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toEqual(open);

  // This build's repair finishes the same creation: one session, begun once and published, its row
  // settled by the facts its own object pushes.
  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect
    .poll(async () => (await runsOf(automation.id))[0])
    .toMatchObject({
      status: "succeeded",
      summary: "Finished by the repair",
    });

  const [run] = await runsOf(automation.id);

  expect(run?.sessionId).toHaveLength(16);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
  expect(await transcript(run!.sessionId!)).toContain("Do the thing");
  expect(requests).toHaveLength(1);
}, 60_000);

it("finishes a creation that died after its adoption, its record, and its first prompt, as one session", async () => {
  for (const step of ["after-adopt", "after-record", "after-begin"] as const) {
    const requests = model(() => answer(`Finished ${step}`));

    await switchOn();

    const automation = await create({ name: `Crash ${step}`, prompt: `Do ${step}` });

    const restore = await runInDurableObject(owner(), (agent) => {
      const realFinish = agent["finishAutomationRun"];
      const realPublish = agent["publishRemote"];

      if (step === "after-begin") {
        // Everything through the first prompt happens, and the publication is where this dies: the
        // marker stays, `begun` is never set in the object, and nothing pushes a row.
        agent["publishRemote"] = async () => {
          throw new Error("crash after begin");
        };

        return { realFinish, realPublish };
      }

      // SAFETY: the test copy mirrors the creator's own steps for the plan it is handed, so it leaves
      // exactly the state a crash at that step does.
      agent["finishAutomationRun"] = async (plan: {
        publicId: string;
        automationId: string;
        runKey: string;
      }) => {
        const stub = env.AGENT.getByName(sessionObjectNameOf(plan.publicId));

        await stub.adopt({
          publicId: plan.publicId,
          spawnKey: `automation-run:${plan.automationId}:${plan.runKey}`,
          model: MODEL,
          thinkingLevel: "medium",
          kind: "automation",
        });

        if (step === "after-record")
          await runInDurableObject(owner(), (owner) =>
            owner["harness"].commit(
              (tx) => recordRunSession(tx, plan.automationId, plan.runKey, plan.publicId),
              BACKGROUND_CONTEXT,
            ),
          );

        throw new Error(`crash ${step}`);
      };

      return { realFinish, realPublish };
    });

    expect(
      (await api(`/automations/${automation.id}/run`, "POST", { requestId: crypto.randomUUID() }))
        .status,
    ).toBe(502);

    await runInDurableObject(owner(), (agent) => {
      agent["finishAutomationRun"] = restore.realFinish;
      agent["publishRemote"] = restore.realPublish;
    });

    const before = await runsOf(automation.id);

    expect(before).toHaveLength(1);

    await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]());

    await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

    const [run] = await runsOf(automation.id);

    // One session for one run: the id the repair published is the one the adoption made.
    expect(run?.sessionId).toHaveLength(16);
    expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(await transcript(run!.sessionId!)).toContain(`Do ${step}`);

    await abortAllDurableObjects();
  }
}, 120_000);

it("borrows exactly its automation's MCP servers, as a run hosted in owner does", async () => {
  model(() => answer("Done"));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
      notion: { type: "http", id: "notion-1", url: "https://mcp.notion.example/mcp" },
    }),
  );

  await switchOn();

  const listed = await create({ name: "With MCP", prompt: "Read", mcpServers: ["linear"] });
  const none = await create({ name: "Without MCP", prompt: "Read" });

  const { body } = await runByHand(listed.id);

  expect((await owner().ownerMcp(body.sessionId!)).scope).toEqual({ allow: ["linear"] });

  const other = await runByHand(none.id);

  // The same answer `mcpScope` gives a run of an automation that lists no server: none at all.
  expect((await owner().ownerMcp(other.body.sessionId!)).scope).toBe(false);
}, 60_000);

/**
 * One run of each kind, settled: a run in an object of its own (the switch on) and a run `owner`
 * hosts (the switch off). This is the pair every comparison below drives the same production call
 * against.
 */
async function bothKindsOfRun() {
  await switchOn();

  const objections = model(() => answer("Done"));

  const own = await create({ name: "Own object", prompt: "Do the thing" });
  const ownId = (await runByHand(own.id)).body.sessionId;

  if (ownId === undefined) throw new Error("the own-object run answered no session");

  await owner().setSessionObjects(false, undefined, { automation: false });

  const hosted = await create({ name: "Hosted", prompt: "Do the thing" });
  const hostedId = (await runByHand(hosted.id)).body.sessionId;

  if (hostedId === undefined) throw new Error("the hosted run answered no session");

  for (const id of [own.id, hosted.id])
    await expect.poll(async () => (await runsOf(id))[0]?.status).toBe("succeeded");

  expect(objections).toHaveLength(2);

  return { ownId, hostedId };
}

it("cannot do yet what a run hosted in owner can: the differences this step leaves, and nothing else", async () => {
  const { ownId, hostedId } = await bothKindsOfRun();

  // SAFETY: `hostedId` is the conversation id `owner` made for the run it hosts — a decimal id, the
  // type this object's own methods take for a conversation.
  const hostedConversation = Number(hostedId) as ConversationId;

  const listAutomations: AutomationToolInput = { action: "list" };

  // 1. The `dolly` tool's session actions (`list_sessions`, `read_session`, `search_sessions`;
  // `usage` is not gated). A run hosted here answers them: its own conversation reads as
  // web-started. A run in an object of its own asks `owner`, which refuses a non-web origin
  // (`originMayReadSessions`, read from its own `session-origin:` record) — the gap this step
  // leaves open.
  const listing = { action: "list_sessions" } as const;

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["answerSelfQuery"](listing, hostedConversation),
    ),
  ).toMatchObject({ ok: true });

  expect(await owner().selfQueryFor({ caller: ownId, request: listing })).toMatchObject({
    ok: false,
  });

  // 2. Messaging a session outside its own family. A run hosted here is web-rooted, so `reach`
  // lets it message every session; a run in an object of its own keeps only the family edges
  // (`deliverFrom`'s `web` leg refuses it, and `originMayReadSessions` refuses its origin).
  expect(
    await runInDurableObject(owner(), (agent) => agent["reachesEverySession"](hostedConversation)),
  ).toBe(true);

  const stranger = await owner().createSession({});

  if (!("id" in stranger)) throw new Error("owner could not create a session");

  const message = { requestId: crypto.randomUUID(), content: "Hello" };

  expect(await owner().deliverFrom(ownId, stranger.id, message)).toMatchObject({
    ok: false,
    error: `No task/session with id \`${stranger.id}\`.`,
  });

  // 3. Being messaged by a session it does not know. A run hosted here is a conversation here, so
  // any web-started session reaches it; a run in an object of its own is refused by `homedTarget`,
  // which decodes the origin record itself and still accepts `kind: "web"` alone.
  expect(await owner().deliverFrom(stranger.id, ownId, message)).toMatchObject({ ok: false });

  // The hosted one is a conversation here, so the same delivery finds it through the local rung
  // (`conversationOf`) rather than `homedTarget`, which is what refuses the one above.
  expect(
    await runInDurableObject(owner(), (agent) => agent["conversationOf"](hostedId)),
  ).toBeDefined();

  // 4. The `automations` tool (Settings > Automations): refused in both, for two different reasons
  // that arrive at the same answer — a run hosted here is refused by `automationsAllowed` because
  // it is a run, and a run in an object of its own by `ownerAutomations`, which decodes the origin
  // record itself and still accepts `kind: "web"` alone.
  expect(
    await runInDurableObject(owner(), (agent) => agent["automationsAllowed"](hostedConversation)),
  ).toBe(false);

  expect(await owner().ownerAutomations(ownId, listAutomations)).toMatchObject({
    refused: expect.any(String),
  });
}, 90_000);

it("spawns at the top of its own tree, exactly as a run hosted in owner does", async () => {
  model(() => answer("Done"));

  await switchOn();

  const automation = await create({ name: "Spawner", prompt: "Delegate" });
  const { body } = await runByHand(automation.id);
  const publicId = body.sessionId!;

  const spawn = (depth: number) =>
    owner().createChildForSessionObject({
      spawnKey: crypto.randomUUID(),
      parentPublicId: publicId,
      model: MODEL,
      thinkingLevel: "medium",
      prompt: "Do the job",
      requestId: crypto.randomUUID(),
      workspace: { checkout: { kind: "none" }, keepsAskOwner: false, start: {}, title: "Worker" },
      mode: "code",
      depth,
    });

  // A run has no parent: it is at the top of a tree of its own, like the web session it is created
  // as, so its own spawn is at depth 0 and anything else is refused.
  await expect(spawn(1)).resolves.toMatchObject({ error: expect.stringContaining("at 0") });

  const spawned = await spawn(0);

  expect(spawned).toMatchObject({ publicId: expect.any(String) });

  // Its own row says where the session came from, so the child's row joins the run's workspace.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](publicId))).toEqual({
    origin: { kind: "automation", automationId: automation.id },
  });
}, 60_000);
