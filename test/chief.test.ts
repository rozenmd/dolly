import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SavedSession } from "../src/session-contracts";
import {
  CHIEF_KEY,
  CHIEF_NAME_KEY,
  isChiefConversation,
  isChiefSession,
  type ChiefRecord,
} from "../src/chief";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { homeKey } from "../src/session-home";
import { sessionOriginKey } from "../src/session-origin";
import { remoteParentKey } from "../src/session-facts";
import { Agent } from "../src/agent";
import { AgentDoc } from "@earendil-works/pi-durable";
import { pullOwnerKey } from "../src/github";
import { asPublicId, sessionObjectNameOf } from "./session-id";
import { headers, signIn } from "./session";
import { mockFetch, TEST_TITLE } from "./titles";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";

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

const answer = (text = "Done") =>
  sse({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });

const toolCall = (name: string, args: Record<string, string>) =>
  sse({
    type: "function_call",
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: JSON.stringify(args),
  });

const owner = () => env.AGENT.getByName("owner");

/**
 * The draft rule an orchestrator's or the chief's prompt carries: a pull request opens as a
 * draft, is marked ready only on checks passed, mergeability, applied findings and no open review
 * thread, and goes back to a draft when it stops being ready.
 */
function expectDraftRule(briefing: string, subject: string) {
  expect(briefing).toContain("opens as a draft");
  expect(briefing).toContain("not ready for a person to review or merge");
  expect(briefing).toContain("github mark_pull_request_ready only when its checks have passed");
  expect(briefing).toContain("review's and the independent read's findings are applied");
  expect(briefing).toContain("no review thread from a trusted author is unresolved");
  expect(briefing).toContain("convert_pull_request_to_draft when it stops being ready");
  expect(briefing).toContain(`or tell the ${subject} to, only after`);
}

async function connectChatGPT() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
}

beforeEach(async () => {
  await reset();
  await signIn();
  await connectChatGPT();
  // Earlier tests' conversations stay behind as ordinary sessions; start without a chief.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.delete([CHIEF_KEY, CHIEF_NAME_KEY]);
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function list() {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  expect(response.status).toBe(200);

  return response.json<SavedSession[]>();
}

const chiefOf = (sessions: readonly SavedSession[]) =>
  sessions.filter((session) => session.chief === true);

async function createSession() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  expect(response.status).toBe(201);

  return (await response.json<{ id: string }>()).id;
}

/** Names are sent as given, including the non-strings the endpoint must refuse. */
const rename = (name: string | number | null) =>
  SELF.fetch("https://worker/api/settings/chief", {
    method: "PUT",
    headers,
    body: JSON.stringify({ name }),
  });

const archive = (id: string, archived: boolean) =>
  SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ archived }),
  });

async function send(id: string, content: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBeLessThan(300);
}

/** Capture every model request body and answer with the given responses, then plain answers. */
function mockModel(responses: (() => Response)[] = []) {
  const bodies: string[] = [];

  mockFetch(async (_, init) => {
    bodies.push(
      new TextDecoder().decode(new Uint8Array(await new Response(init?.body).arrayBuffer())),
    );

    return (responses.shift() ?? answer)();
  });

  return bodies;
}

async function disconnectChatGPT() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.delete("credential:openai");
  });
}

it("creates the chief of staff exactly once, however often and concurrently sessions are listed", async () => {
  // Count the conversations earlier tests left, without creating a chief.
  await disconnectChatGPT();
  const before = (await list()).length;
  await connectChatGPT();

  const lists = await Promise.all(Array.from({ length: 6 }, () => list()));
  const again = await list();

  for (const sessions of [...lists, again]) {
    // One more session: no second chief and no orphaned conversation.
    expect(sessions).toHaveLength(before + 1);
    expect(chiefOf(sessions)).toHaveLength(1);
  }

  const [chief] = chiefOf(again);
  expect(lists.every((sessions) => chiefOf(sessions)[0]?.id === chief?.id)).toBe(true);
  expect(chief).toMatchObject({ title: "Dolly", repository: "", archived: false });

  const record = await runInDurableObject(owner(), async (_, state) =>
    state.storage.get<ChiefRecord>(CHIEF_KEY),
  );

  expect(record?.session).toBe(chief?.id);

  // Other sessions are ordinary work sessions, listed beside it.
  const work = await createSession();
  const sessions = await list();
  expect(chiefOf(sessions).map((session) => session.id)).toEqual([chief?.id]);
  expect(sessions.find((session) => session.id === work)?.chief).toBeUndefined();
});

it("waits for a subscription before creating the chief of staff", async () => {
  await disconnectChatGPT();
  expect(chiefOf(await list())).toEqual([]);

  await connectChatGPT();
  expect(chiefOf(await list())).toHaveLength(1);
});

it("lists the chief under the name set in Settings and validates it", async () => {
  const read = async () =>
    (await SELF.fetch("https://worker/api/settings/chief", { headers })).json<{ name: string }>();

  expect(await read()).toEqual({ name: "Dolly" });

  const renamed = await rename("  Ada  ");
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toEqual({ name: "Ada" });
  expect(await read()).toEqual({ name: "Ada" });
  expect(chiefOf(await list()).map((session) => session.title)).toEqual(["Ada"]);

  for (const name of ["", "   ", "x".repeat(41), "Ada\u0007", "Line\nbreak", 42, null]) {
    const response = await rename(name);
    expect(response.status, JSON.stringify(name)).toBe(400);
  }

  // Forty characters is the limit, counted as characters rather than UTF-16 units.
  expect((await rename("🦊".repeat(40))).status).toBe(200);
  expect(await read()).toEqual({ name: "🦊".repeat(40) });
  await rename("Ada");
  expect(chiefOf(await list()).map((session) => session.title)).toEqual(["Ada"]);
});

it("refuses to archive the chief of staff", async () => {
  const [chief] = chiefOf(await list());
  const refused = await archive(chief!.id, true);

  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "The chief of staff can't be archived" });
  expect(chiefOf(await list())[0]?.archived).toBe(false);

  // Its conversation id is refused too, not only its public id.
  const record = await runInDurableObject(owner(), async (_, state) =>
    state.storage.get<ChiefRecord>(CHIEF_KEY),
  );

  expect((await archive(String(record?.conversation), true)).status).toBe(409);

  // Other sessions still archive.
  const work = await createSession();
  expect((await archive(work, true)).status).toBe(200);
  expect((await list()).find((session) => session.id === work)?.archived).toBe(true);
});

it("briefs the chief with its name and lets it read the owner's sessions", async () => {
  await rename("Ada");
  const [chief] = chiefOf(await list());
  const work = await createSession();
  const bodies = mockModel([() => toolCall("dolly", { action: "list_sessions" })]);

  await send(chief!.id, "Who is working on what?");
  await expect.poll(() => bodies.length).toBe(2);

  expect(bodies[0]).toContain("You are Ada, the owner's chief of staff.");
  expect(bodies[0]).toContain("send_to_session");
  // It doesn't call a pull request ready to merge without checking CI and open threads itself: the
  // bullet points at the re-read bullet, which names the two reads it must do in that turn.
  expect(bodies[0]).toContain("Never tell the owner a pull request is ready to merge");
  expect(bodies[0]).toContain(
    "before calling an open one ready, also read_pull_request_checks and list_pull_request_comments (filter unresolved) in that turn",
  );
  expectDraftRule(bodies[0], "task");
  // The chief marks a task's pull request ready only after verifying that itself.
  expect(bodies[0]).toContain("only after verifying that yourself");
  // It may mark a task's pull request ready, but "ready" means the same in a message and on GitHub.
  expect(bodies[0]).toContain("on GitHub mean the same thing");
  // The reads live in the re-read bullet; the one thing it can't say is which mergeability blocks.
  expect(bodies[0]).toContain("conflicting or unknown is not ready");
  // MCP lookups go to `scratch` workers (an `ask` worker gets no MCP), and investigations to workers.
  expect(bodies[0]).toContain(
    "or `scratch` when it needs no repository or uses connected MCP servers",
  );
  expect(bodies[0]).not.toContain("mode `ask` for investigation. ");
  // A `scratch` worker takes no `repo`: spawn_task would resolve it first and could refuse.
  expect(bodies[0]).toContain("a `scratch` worker gets no `repo`");
  expect(bodies[0]).toContain("Coordinate, don't investigate.");
  expect(bodies[0]).toContain("`scratch` for anything that uses a connected MCP server");
  expect(bodies[0]).toContain("spawn a `scratch` worker; don't fetch the logs yourself");
  // Work in an orchestrator's area goes to that orchestrator, found by list_sessions' flag.
  expect(bodies[0]).toContain("Route to orchestrators first.");
  expect(bodies[0]).toContain("list them with list_sessions `orchestrator: true`");
  // Requests match an orchestrator's area, not a title the owner may rename.
  expect(bodies[0]).toContain("a request against their `area`");
  expect(bodies[0]).toContain("Spawn a worker yourself only when no orchestrator covers the area.");
  expect(bodies[0]).toContain("send_to_session to that orchestrator, not spawn_task");
  // Workers are cheap: every piece gets its own fresh worker at once, never queued behind one.
  expect(bodies[0]).toContain("For work no orchestrator covers");
  expect(bodies[0]).toContain("cheap to start");
  expect(bodies[0]).toContain("own fresh worker");
  expect(bodies[0]).toContain("start together all that can start now");
  expect(bodies[0]).toContain(
    "Never queue a new job behind a busy worker or hand one a list of jobs",
  );
  expect(bodies[0]).toContain("a failing check or review finding that no live worker owns");
  expect(bodies[0]).toContain("no live worker owns gets its own worker as soon as it is known");
  // Follow-ups go to the session that owns the work; a separate job on its branch goes fresh.
  expect(bodies[0]).toContain("the task, pull request, branch or thread it already owns");
  expect(bodies[0]).toContain("its failing checks and review findings included");
  expect(bodies[0]).toContain("a separate job on that branch");
  expect(bodies[0]).toContain("gets a fresh worker on that branch instead");
  expect(bodies[0]).toContain("retitles itself first with `retitle_session`");
  // A worker joining an existing pull request takes `branch`, and shares its files.
  expect(bodies[0]).toContain("`branch` set to its branch");
  expect(bodies[0]).toContain("split the files between them");
  expect(bodies[0]).toContain("merge or rebase onto it");
  expect(bodies[0]).not.toContain(
    "send it the follow-up with send_to_session instead of starting another",
  );
  expect(bodies[0]).toContain("without registering a session_turn wait on the orchestrator");
  expect(bodies[0]).toContain("arm a deadline check with schedule_prompt");
  expect(bodies[0]).toContain("cancel it with cancel_scheduled_prompt when the callback arrives");
  // A pull request's status is re-read in the turn that mentions it, relayed reports included.
  expect(bodies[0]).toContain("Re-read a pull request before pointing the owner at it.");
  expect(bodies[0]).toContain("never ask the owner to merge one that is already merged");
  expect(bodies[0]).toContain("leave out a pull request you didn't re-read this turn");
  expect(bodies[0]).toContain("their report may be hours old");
  // Readiness needs this turn's checks and threads too, not only the pull request's state.
  expect(bodies[0]).toContain(
    "before calling an open one ready, also read_pull_request_checks and list_pull_request_comments (filter unresolved) in that turn",
  );
  expect(bodies[0]).toContain("A read_pull_request is coordination, not investigation.");
  // A web-app session: the dolly tool lists sessions for it, marking the chief.
  expect(bodies[1]).toContain(String.raw`\"chief\":true`);
  expect(bodies[1]).toContain(work);

  // Other sessions get no briefing.
  await send(work, "Fix the bug");
  await expect.poll(() => bodies.length).toBe(3);
  expect(bodies[2]).not.toContain("chief of staff");
});

it("hands an orchestrator the request itself, not a plan for its workers", async () => {
  const [chief] = chiefOf(await list());
  const bodies = mockModel();

  await send(chief!.id, "Ask the API orchestrator to fix the login bug");
  await expect.poll(() => bodies.length).toBe(1);

  // The chief passes the owner's request on; splitting it into workers is the orchestrator's job.
  expect(bodies[0]).toContain(
    "Pass it the request itself (the owner's words and the context it lacks)",
  );
  expect(bodies[0]).toContain("never tell it how many workers to use or what order to work in");
  expect(bodies[0]).toContain("splitting the work is its job");
});

it("briefs the chief to split a job and start every piece at once", async () => {
  const [chief] = chiefOf(await list());
  const bodies = mockModel();

  await send(chief!.id, "Build the settings page");
  await expect.poll(() => bodies.length).toBe(1);

  // Split the request first: start together all that can start now, the rest as soon as it can.
  expect(bodies[0]).toContain(
    "split it into every piece that can run at the same time, start together all that can start now, each on its own fresh worker, and start each remaining piece the moment its input exists rather than when the others finish",
  );
  // The three shapes: a change, a diagnosis and research.
  expect(bodies[0]).toContain(
    "For a change, that is the build, its evidence where there is any to gather (screenshots, measurements) and, from the first push, an independent read",
  );
  expect(bodies[0]).toContain("for a diagnosis, one worker per plausible cause");
  expect(bodies[0]).toContain("for research, one worker per source or question");
  expect(bodies[0]).toContain("Use a single worker only when the job can't be split");
  // The sentence after it no longer repeats the screenshots and the read as things to react to.
  expect(bodies[0]).not.toContain("screenshots and an independent read each get their own worker");
  // It starts them with spawn_task, and still never queues one behind a busy worker.
  expect(bodies[0]).toContain(
    "Start them with spawn_task. Never queue a new job behind a busy worker or hand one a list of jobs: a failing check or review finding that no live worker owns gets its own worker as soon as it is known",
  );
});

it("follows up on a web session by the id list_sessions reports", async () => {
  const [chief] = chiefOf(await list());
  const work = await createSession();

  const bodies = mockModel([
    () => toolCall("send_to_session", { id: work, message: "Status on the bug?" }),
  ]);

  await send(chief!.id, "Ask the bug session for a status");
  // The chief's request, its tool result, then the work session's turn on the delivered message.
  await expect.poll(() => bodies.length).toBeGreaterThanOrEqual(3);

  expect(bodies[1]).not.toContain("No task/session");
  expect(bodies.slice(2).some((body) => body.includes("Status on the bug?"))).toBe(true);
});

it("keeps delegating and remembering every child past 32", async () => {
  mockFetch(async () => answer());
  const [chief] = chiefOf(await list());

  const children = async () => {
    const response = await SELF.fetch(`https://worker/api/sessions/${chief!.id}/children`, {
      headers,
    });

    return (await response.json<{ children: { id: string; state: string }[] }>()).children;
  };

  const total = async () => {
    const response = await SELF.fetch(`https://worker/api/sessions/${chief!.id}/children`, {
      headers,
    });

    return (await response.json<{ total: number }>()).total;
  };

  const spawned: string[] = [];

  for (let count = 0; count < 40; count++) {
    const response = await SELF.fetch(`https://worker/api/sessions/${chief!.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: `Task ${count}`, requestId: crypto.randomUUID() }),
    });

    expect(response.status, `spawn ${count}`).toBe(202);
    spawned.push((await response.json<{ id: string }>()).id);
    await expect
      .poll(async () => (await children()).every((child) => child.state === "idle"), {
        timeout: 4000,
      })
      .toBe(true);
  }

  // No cap and no retirement: every child is kept, so its reports and status stay reachable.
  expect(await total()).toBe(40);
  expect((await children()).map((child) => child.id)).toEqual(spawned.toReversed());
}, 60_000);

it("has no coordinator mode, and ignores the flag in older session metadata", async () => {
  const work = await createSession();

  const configure = await SELF.fetch(`https://worker/api/sessions/${work}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ coordinator: true }),
  });

  expect(configure.status).toBe(400);

  // A session switched to coordinator mode before the mode was removed.
  await runInDurableObject(owner(), async (_, state) => {
    const conversation = await state.storage.get<ConversationId>(`session:${work}`);
    const key = sessionMetadataKey(conversation!);
    await state.storage.put(key, { ...(await state.storage.get<object>(key)), coordinator: true });
  });

  const sessions = await list();
  const listed = sessions.find((session) => session.id === work);
  expect(listed).toBeDefined();
  expect(listed).not.toHaveProperty("coordinator");
  expect(listed?.chief).toBeUndefined();

  const bodies = mockModel();
  await send(work, "Plan it");
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).not.toContain("Coordinator mode is on");
  expect(bodies[0]).not.toContain("chief of staff");
});

it("starts a workspace for each session the chief spawns, unlike other sessions' children", async () => {
  mockFetch(async () => answer());
  const [chief] = chiefOf(await list());
  const work = await createSession();

  const spawn = async (parent: string) => {
    const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "Fix the bug", requestId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(202);

    return (await response.json<{ id: string }>()).id;
  };

  const delegated = await spawn(chief!.id);
  const investigation = await spawn(chief!.id);
  const nested = await spawn(work);

  // Give them repositories, as spawn_task with `repo` does: an investigation (mode ask) is
  // read-only, like an automatic review, and the nested child too.
  await runInDurableObject(owner(), async (agent) => {
    for (const [id, readOnly] of [
      [delegated, false],
      [investigation, true],
      [nested, true],
    ] as const) {
      const { id: conversation } = Option.getOrThrow(
        await Effect.runPromise(agent["conversation"](id)),
      );

      await agent["harness"].commit(async (tx) => {
        const doc = await tx.doc(ConversationWorkspace, conversation);
        doc.config = workspaceConfig({ repository: "octocat/project", ref: "main" }, id, {
          readOnly,
        });
      }, BACKGROUND_CONTEXT);
    }
  });

  await expect
    .poll(async () => {
      const sessions = await list();

      return [delegated, investigation, nested].every((id) =>
        sessions.some((session) => session.id === id),
      );
    })
    .toBe(true);

  const sessions = await list();
  const byId = new Map(sessions.map((session) => [session.id, session]));

  // The chief's child keeps its link to the chief but is a workspace of its own.
  expect(byId.get(delegated)?.parentId).toBe(chief!.id);
  expect(byId.get(delegated)?.workspaceId).toBeDefined();
  expect(byId.get(delegated)?.workspaceId).not.toBe(byId.get(chief!.id)?.workspaceId);

  // Spawned sessions record when they were created, as sessions the owner creates do.
  for (const id of [delegated, investigation, nested])
    expect(byId.get(id)?.createdAt, id).toBeGreaterThan(0);

  // A read-only delegation is not mistaken for an automatic review, so the sidebar lists it.
  expect(byId.get(investigation)?.automation).toBeUndefined();
  expect(byId.get(investigation)?.workspaceId).not.toBe(byId.get(delegated)?.workspaceId);

  // A work session's child still joins its parent's workspace; read-only, it stays labelled.
  expect(byId.get(nested)?.parentId).toBe(work);
  expect(byId.get(nested)?.workspaceId).toBe(byId.get(work)?.workspaceId);
  expect(byId.get(nested)?.automation).toBe("review");

  // New sessions join the chief's child's workspace by the id the list gives it, with its repository.
  const joined = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId: byId.get(delegated)?.workspaceId }),
  });

  expect(joined.status).toBe(201);
  const tab = await joined.json<{ id: string; workspaceId: string }>();
  expect(tab.workspaceId).toBe(byId.get(delegated)?.workspaceId);

  const after = new Map((await list()).map((session) => [session.id, session]));
  expect(after.get(tab.id)).toMatchObject({
    workspaceId: byId.get(delegated)?.workspaceId,
    repository: "octocat/project",
  });
  // The chief's session stays the oldest, so it stays the workspace's first tab and names its row.
  expect(after.get(tab.id)?.createdAt).toBeGreaterThanOrEqual(byId.get(delegated)?.createdAt ?? 0);
  expect(after.get(delegated)?.createdAt).toBe(byId.get(delegated)?.createdAt);

  // Another session's child still names no workspace.
  const refused = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId: nested }),
  });

  expect(refused.status).toBe(409);

  // The chief's delegation names a workspace of its own because the record says it is the chief's
  // child (workspaceSource); a chief recorded without a conversation (chief.ts) is no child's
  // chief, so the same join answers as another session's child's does.
  await runInDurableObject(owner(), async (_, state) => {
    const current = await state.storage.get<ChiefRecord>(CHIEF_KEY);
    await state.storage.put(CHIEF_KEY, { session: current!.session } satisfies ChiefRecord);
  });

  const orphaned = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId: byId.get(delegated)?.workspaceId }),
  });

  expect(orphaned.status).toBe(409);
}, 30_000);

it("starts an orchestrator that is listed as one and briefed to delegate its area", async () => {
  const response = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true }),
  });

  expect(response.status).toBe(201);
  const lead = (await response.json<{ id: string }>()).id;
  const work = await createSession();
  const sessions = await list();

  expect(sessions.find((session) => session.id === lead)?.orchestrator).toBe(true);
  expect(sessions.find((session) => session.id === work)?.orchestrator).toBeUndefined();

  const bodies = mockModel();
  await send(lead, "Own the public API in api/");
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).toContain("You are an orchestrator");
  expect(bodies[0]).toContain("Use send_to_session to that sender only for a decision");
  expect(bodies[0]).toContain("one consolidated final result with links");
  // It re-reads a pull request before pointing the owner at it, as the chief does.
  expect(bodies[0]).toContain("Re-read a pull request before pointing the owner at it.");
  expect(bodies[0]).toContain("leave out a pull request you didn't re-read this turn");
  expect(bodies[0]).toContain("open as a draft");
  expect(bodies[0]).not.toContain("their report may be hours old");
  expect(bodies[0]).not.toContain("chief of staff");
  // A worker's pull request opens as a draft and the orchestrator marks it ready itself.
  expectDraftRule(bodies[0], "worker");
  expect(bodies[0]).toContain("on GitHub mean the same thing");
  // It checks the pull request itself before telling the owner it is ready: every check, the
  // mergeability (conflicting or unknown is not ready) and the unresolved threads.
  expect(bodies[0]).toContain("never tell the owner a pull request is ready to merge on less");
  expect(bodies[0]).toContain(
    "its checks, mergeability (conflicting or unknown is not ready) and unresolved threads",
  );
  expect(bodies[0]).toContain("before calling an open one ready, also read_pull_request_checks");
  // Investigations go to workers, never into the orchestrator's own turn.
  expect(bodies[0]).toContain("Coordinate, don't investigate.");
  expect(bodies[0]).toContain("spawn a `scratch` worker; don't fetch the logs yourself");
  expect(bodies[0]).not.toContain("Do small, quick things");
  // Workers are cheap: every piece gets its own fresh worker at once, never queued behind one.
  expect(bodies[0]).toContain("cheap to start");
  expect(bodies[0]).toContain("own fresh worker");
  expect(bodies[0]).toContain("start together all that can start now");
  expect(bodies[0]).toContain(
    "Never queue a new job behind a busy worker or hand one a list of jobs",
  );
  expect(bodies[0]).toContain("a failing check or review finding that no live worker owns");
  expect(bodies[0]).toContain("no live worker owns gets its own worker as soon as it is known");
  expect(bodies[0]).not.toContain("screenshots and an independent read each get their own worker");
  // Follow-ups go to the worker that owns the work; a separate job on its branch goes fresh.
  expect(bodies[0]).toContain("the task, pull request or branch it already owns");
  expect(bodies[0]).toContain("its failing checks and review findings included");
  expect(bodies[0]).toContain("a separate job on that branch");
  expect(bodies[0]).toContain("gets a fresh worker on that branch instead");
  expect(bodies[0]).toContain("retitles itself first with `retitle_session`");
  // A worker joining an existing pull request takes `branch`, and shares its files.
  expect(bodies[0]).toContain("`branch` set to its branch");
  expect(bodies[0]).toContain("split the files between them");
  expect(bodies[0]).toContain("merge or rebase onto it");
  expect(bodies[0]).not.toContain(
    "send it the follow-up with send_to_session instead of starting another",
  );

  // Other sessions get no briefing.
  await send(work, "Fix the bug");
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]).not.toContain("You are an orchestrator");

  // It starts a workspace of its own: joining another's is refused.
  const workspaceId = (await list()).find((session) => session.id === work)?.workspaceId;
  const before = (await list()).length;

  const joined = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true, workspaceId }),
  });

  expect(joined.status).toBe(409);
  expect(await joined.json()).toEqual({ error: "An orchestrator starts a workspace of its own" });
  expect(await list()).toHaveLength(before);
});

it("gives the chief of staff's new workers its worker model and effort, as for an orchestrator", async () => {
  mockFetch(async () => answer());
  const [chief] = chiefOf(await list());

  const spawn = async () => {
    const response = await SELF.fetch(`https://worker/api/sessions/${chief!.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "Task", requestId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(202);

    const { id } = await response.json<{ id: string }>();

    return (await list()).find((session) => session.id === id);
  };

  expect((await spawn())?.model).toBe(chief!.model);

  const set = await SELF.fetch(`https://worker/api/sessions/${chief!.id}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ workerModel: "gpt-5.5", workerThinkingLevel: "low" }),
  });

  expect(set.status).toBe(200);
  expect(chiefOf(await list())[0]).toMatchObject({
    workerModel: "gpt-5.5",
    workerThinkingLevel: "low",
  });
  expect(await spawn()).toMatchObject({ model: "gpt-5.5", thinkingLevel: "low" });
});

/** A spawn_task declaration as a model request carries it, with the names of its properties. */
const SpawnTaskDeclaration = Schema.Struct({
  name: Schema.Literal("spawn_task"),
  parameters: Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
});

/** A JSON value, as a model request body decodes to. */
type Json = typeof Schema.Json.Type;

const JsonObject = Schema.Record(Schema.String, Schema.Json);

/** The sorted property names of every spawn_task declaration a model request body offers. */
function spawnTaskProperties(body: string) {
  const offered: string[][] = [];

  const visit = (value: Json): void => {
    if (Array.isArray(value)) return value.forEach(visit);

    if (!Schema.is(JsonObject)(value)) return;

    const declaration = Option.getOrUndefined(
      Schema.decodeUnknownOption(SpawnTaskDeclaration)(value),
    );

    if (declaration) offered.push(Object.keys(declaration.parameters.properties).sort());

    Object.values(value).forEach(visit);
  };

  visit(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(body));

  return offered;
}

it("offers the chief, an orchestrator and an ordinary session a spawn_task with no model, effort or speed", async () => {
  const [chief] = chiefOf(await list());

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true }),
  });

  expect(created.status).toBe(201);
  const lead = (await created.json<{ id: string }>()).id;
  const work = await createSession();
  const bodies = mockModel();

  for (const [index, id] of [chief!.id, lead, work].entries()) {
    await send(id, `Hello ${index}`);
    await expect.poll(() => bodies.length).toBe(index + 1);

    // The only arguments the model is offered: nothing names a worker's model, effort or speed.
    expect(spawnTaskProperties(bodies[index] ?? "")).toEqual([
      ["branch", "isolatedWorktree", "issue", "mode", "prompt", "repo"],
    ]);
  }
});

/**
 * The chief's record with its conversation dropped: the shape a later step writes for a chief that
 * lives in a session object of its own (`ChiefRecord` in chief.ts). Nothing writes it yet, so the
 * key is seeded directly — as test/session-objects-setting.test.ts seeds a stored setting — and the
 * record it replaced is returned, for the id and conversation the readers are asked about.
 */
async function forgetChiefConversation() {
  return runInDurableObject(owner(), async (_, state) => {
    const stored = await state.storage.get<ChiefRecord>(CHIEF_KEY);
    await state.storage.put(CHIEF_KEY, { session: stored!.session } satisfies ChiefRecord);

    return stored!;
  });
}

/** The chief's stored session metadata, by the conversation its record names. */
async function chiefMetadata(publicId: string) {
  return runInDurableObject(owner(), async (_, state) => {
    const conversation = await state.storage.get<ConversationId>(`session:${publicId}`);

    return state.storage.get<{ title?: string; autoTitled?: boolean }>(
      sessionMetadataKey(conversation!),
    );
  });
}

/** Wait for a faked model request carrying `text`, and return it. */
async function requestWith(bodies: readonly string[], text: string) {
  await expect
    .poll(() => bodies.some((body) => body.includes(text)), { timeout: 15_000 })
    .toBe(true);

  return bodies.find((body) => body.includes(text)) ?? "";
}

it("treats a chief recorded without a conversation as no conversation's chief", async () => {
  const [chief] = chiefOf(await list());

  const isChief = (conversation: ConversationId) =>
    runInDurableObject(owner(), (agent) => agent["hostsChief"](conversation));

  const before = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ChiefRecord>(CHIEF_KEY),
  );

  // The Slack origin and relay checks ask `hostsChief` (the reader that also answers for a chief in
  // an object of its own), and a Slack turn can no longer be reached with a conversation-less record
  // (the intake refuses first, test/slack-chief.test.ts), so the reader they ask is asked here,
  // before and after the record loses its conversation.
  expect(await isChief(before!.conversation!)).toBe(true);

  const record = await forgetChiefConversation();

  expect(record.conversation).toBeDefined();
  expect(record.conversation).toBe(before?.conversation);
  expect(await isChief(record.conversation!)).toBe(false);

  // The session-keyed readers still find it: one row, marked as the chief and titled by its name,
  // and the record left exactly as seeded — nothing re-created a chief beside it or rewrote one.
  const sessions = await list();

  expect(chiefOf(sessions).map((session) => [session.id, session.title])).toEqual([
    [chief!.id, "Dolly"],
  ]);
  expect(
    await runInDurableObject(owner(), (_, state) => state.storage.get<ChiefRecord>(CHIEF_KEY)),
  ).toEqual({ session: record.session });

  // The briefing is no conversation's any more (chief.ts), and the turn still runs: the prompt
  // section answers "not the chief" rather than throwing, and nothing else skips the session.
  const bodies = mockModel();

  await send(chief!.id, "Who is working on what?");
  await expect.poll(() => bodies.length).toBeGreaterThanOrEqual(1);
  expect(bodies[0]).not.toContain("chief of staff");

  // autoTitle skips the chief; with no conversation to be the chief of, it titles the session like
  // any other, in the one cheap model call a chief never makes (test/titles.ts answers it, so it
  // never reaches the request bodies above).
  await expect
    .poll(() => chiefMetadata(chief!.id), { timeout: 15_000 })
    .toMatchObject({
      autoTitled: true,
      title: TEST_TITLE,
    });
}, 30_000);

it("lets a chief recorded without a conversation be retitled and archived", async () => {
  const [chief] = chiefOf(await list());
  await forgetChiefConversation();

  // nameSession refuses the chief, because the sidebar shows its configured name; with no
  // conversation it saves the exact title like any other session, and the tool says so.
  const bodies = mockModel([() => toolCall("retitle_session", { title: "Desk" })]);

  await send(chief!.id, "Call yourself something else");
  const answered = await requestWith(bodies, "Desk");

  expect(answered).not.toBe("");
  expect(answered).not.toContain("always titled by its name");

  // The archive refusal is conversation-keyed too: the session archives instead of 409ing, and the
  // record is still the one it was seeded with.
  expect((await archive(chief!.id, true)).status).toBe(200);
  expect((await list()).find((session) => session.id === chief!.id)?.archived).toBe(true);
}, 30_000);

it("keeps ask_owner for the chief's children only while its record names a conversation", async () => {
  const [chief] = chiefOf(await list());

  const spawn = async (content: string) => {
    const response = await SELF.fetch(`https://worker/api/sessions/${chief!.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(202);

    return (await response.json<{ id: string }>()).id;
  };

  const ask = async (child: string, content: string) => {
    const sent = await SELF.fetch(
      `https://worker/api/sessions/${chief!.id}/children/${child}/messages`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
      },
    );

    expect(sent.status).toBe(202);
  };

  // The spawn rule (childrenAskOwner): a chief's delegation keeps ask_owner, so it can flag the
  // owner, and a spawned worker's decisions otherwise go to its parent.
  const offered = mockModel();

  const first = await spawn("First task");
  const child = await requestWith(offered, "First task");

  expect(child).toContain('"ask_owner"');

  // The runtime rule (askOwner) agrees: the question is the owner's, so it is accepted.
  const allowed = mockModel([() => toolCall("ask_owner", { question: "Which one?" })]);

  await ask(first, "Ask the owner");
  expect(await requestWith(allowed, "End your turn now with the question in your reply")).not.toBe(
    "",
  );

  // With the conversation gone from the record, neither answers for the chief any more: the same
  // session's question is refused with the spawned-session rule, and a new delegation is spawned
  // without the tool at all.
  await forgetChiefConversation();

  const refused = mockModel([() => toolCall("ask_owner", { question: "Which one?" })]);

  await ask(first, "Ask the owner again");
  expect(await requestWith(refused, "This is a spawned session")).not.toBe("");

  const after = mockModel();

  await spawn("Second task");
  expect(await requestWith(after, "Second task")).not.toContain('"ask_owner"');
}, 60_000);

it("never answers yes for a malformed chief record, or an id that is not one", () => {
  // The record is read from storage as a `ChiefRecord` whatever it holds, so both helpers must
  // answer no for an id that is absent — an unguarded `undefined === undefined` would say yes — and
  // for a `session` that is not a string at all.
  // SAFETY: these are the shapes a malformed stored record can hold, read as the record is read
  // from storage; the helpers are what must survive them, which is what this test asks.
  const noSession = JSON.parse('{"conversation":7}') as ChiefRecord;
  // SAFETY: as above: a stored `session` of the wrong type, which no writer here produces.
  const stringSession = JSON.parse('{"session":42}') as ChiefRecord;

  expect(isChiefSession({ session: "abc" }, "abc")).toBe(true);
  expect(isChiefSession({ session: "abc" }, "abd")).toBe(false);
  expect(isChiefSession({ session: "abc" }, undefined)).toBe(false);
  expect(isChiefSession(noSession, undefined)).toBe(false);
  expect(isChiefSession(stringSession, "42")).toBe(false);
  expect(isChiefSession(undefined, undefined)).toBe(false);

  // The conversation-keyed helper answers the same way about the same records.
  expect(isChiefConversation(noSession, 7)).toBe(true);
  expect(isChiefConversation(noSession, undefined)).toBe(false);
  expect(isChiefConversation(stringSession, 42)).toBe(false);
  expect(isChiefConversation(undefined, undefined)).toBe(false);
});

// ── A new chief, in an object of its own (`chief` switch) ───────────────────────────────────────

/** The conversations one object's own Pi storage holds. */
function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

/** One session object's own conversation id, which its storage keys are written under. */
async function conversationOf(name: string): Promise<ConversationId> {
  const conversation = await runInDurableObject(
    env.AGENT.getByName(name),
    (agent) => agent["adopted"]?.conversation,
  );

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  return conversation;
}

/** Send the push the creation's own coalesced timer would, now. */
async function pushFacts(name: string) {
  await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["flushRemoteFacts"]());
}

/** The switch this track is behind, on and alone: the worker switch and every other kind stay off. */
async function switchChiefOn() {
  await owner().setSessionObjects(false, undefined, { chief: true });
}

/** The chief as `owner` makes it: the record `ensureChief` answers, or undefined when it refuses. */
function ensureChief() {
  return runInDurableObject(owner(), (agent) => agent["ensureChief"]());
}

/** `owner`'s key-value calls from here until the spies are restored, and only its own. */
function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
    };

    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });
}

/** The storage operations those spies recorded, as the counts this change is measured by. */
function counted(spies: {
  get: { mock: { calls: readonly unknown[][] } };
  put: { mock: { calls: readonly unknown[][] } };
  list: { mock: { calls: readonly unknown[][] } };
  delete: { mock: { calls: readonly unknown[][] } };
}) {
  return {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
    delete: spies.delete.mock.calls.length,
  };
}

/** Every key the recorded `get` calls read, one entry per key (a batched read is flattened). */
function getKeysOf(spies: { get: { mock: { calls: readonly unknown[][] } } }) {
  return spies.get.mock.calls.flatMap((call) => (Array.isArray(call[0]) ? call[0] : [call[0]]));
}

/** The keys one `put` call wrote: the entries object it was handed, or the single key. */
function putKeys(call: readonly unknown[]): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
}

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

/** The chief's row, once its object's first push has landed. */
async function chiefRow(id: string) {
  await expect
    .poll(async () => (await list()).some((session) => session.id === id), { timeout: 20_000 })
    .toBe(true);

  return (await list()).find((session) => session.id === id);
}

it("creates a new chief in an object of its own, in one claim put, behind the `chief` switch", async () => {
  await switchChiefOn();

  // The object's first push is held, so everything counted below is the creation itself.
  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const puts = await countStorage();

  const record = await ensureChief();

  // The counts first: `stored()` reads `owner`'s storage too, and would be counted.
  //
  // The start `startSession` runs settles the model and the owner's defaults (four credential
  // reads, the Go account's list, one batched defaults read), then the creation reads its claim,
  // settles them again for what it stores (the same four, the search object a parentless session
  // takes, the nine-key defaults batch), and `owner`'s own publication reads the three records
  // that say it made the session. Sixteen reads for a chief nobody asked for by name — the web
  // creation's own ten, plus `startSession`'s five, plus its record, read before the switch.
  expect(puts.get.mock.calls.map((call) => call[0])).toEqual([
    CHIEF_KEY,
    "credential:openai",
    "credential:anthropic",
    "credential:opencode-go",
    "opencode-go:models",
    [
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
    ],
    // The creator's own claim read: the record, which names the id it resumes from.
    CHIEF_KEY,
    "credential:openai",
    "credential:anthropic",
    "credential:opencode-go",
    "opencode-go:models",
    "search-shard:current",
    [
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "opencode-go:models",
      "settings:claude-transport",
    ],
    // Its publication: no parent's registry holds it, so the two records that say `owner` made it
    // and its home.
    remoteParentKey(asPublicId(record!.session)),
    sessionOriginKey(asPublicId(record!.session)),
    homeKey(asPublicId(record!.session)),
  ]);
  expect(counted(puts)).toEqual({ get: 16, put: 1, list: 0, delete: 1 });

  // SAFETY: a chief's id is minted by `createSessionObjectNow` (`mintObjectSessionId`), so it is a
  // public id; `homeKey` and `sessionObjectNameOf` are what take one, and `record` is `{session}`.
  const id = asPublicId(record!.session);
  const home = sessionObjectNameOf(id);

  // One put of five keys — the claim (the chief's own record), the home, the origin record, the
  // open marker and the routing gate's flag — and nothing else: no `create:` key, no parent, no
  // branch list, no per-session record of the search object, no workspace record.
  expect(puts.put.mock.calls.map(putKeys)).toEqual([
    [CHIEF_KEY, homeKey(id), sessionOriginKey(id), `create-open:${id}`, "homes:any"],
  ]);

  // Published, so the marker it wrote is gone: one delete in the session's life.
  expect(puts.delete.mock.calls.map((call) => call[0])).toEqual([`create-open:${id}`]);

  // Its record is the claim, and the claim is the record: the session and nothing else.
  expect(record).toEqual({ session: id });
  expect(id).toHaveLength(16);

  held.mockRestore();

  expect(await stored("owner", CHIEF_KEY)).toEqual({ session: id });
  expect(await stored("owner", homeKey(id))).toBe(home);
  expect(await stored("owner", sessionOriginKey(id))).toEqual({
    kind: "web",
    at: expect.any(Number),
  });
  expect(await stored("owner", "homes:any")).toBe(true);

  const keys = await keysOf("owner");

  expect(keys.filter((key) => key.startsWith("create:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("create-open:"))).toEqual([]);
  expect(keys).not.toContain(`child-parent:${id}`);
  expect(keys).not.toContain(`child-branch:${id}`);
  expect(keys).not.toContain(`session:${id}`);
  expect(keys).not.toContain(`session-alias:${id}`);

  // Its own object: one conversation, its own meta with the flag its creation settled, and nothing
  // of `owner`'s.
  expect(await conversationsOf(home)).toHaveLength(1);
  expect(
    await stored<SessionMetadata>(home, sessionMetadataKey(await conversationOf(home))),
  ).toMatchObject({ chief: true, speed: "standard", autoFallback: true });

  // Nothing is listed before its object reports: the row is that push's.
  expect((await owner().sessions()).find((row) => row.id === id)).toBeUndefined();

  await pushFacts(home);

  // Marked as the chief and titled by the name in Settings, on the row the list serves: the same
  // two things `owner` does for a chief it hosts itself.
  expect(await chiefRow(id)).toMatchObject({ id, chief: true, title: "Dolly", repository: "" });
  expect(chiefOf(await list())).toHaveLength(1);
}, 60_000);

it("answers a repeat with the record it wrote, and writes nothing again", async () => {
  await switchChiefOn();

  const first = await ensureChief();

  const puts = await countStorage();

  expect(await ensureChief()).toEqual(first);
  // One read: the record that already names the chief. No claim written, no second mint, no adoption
  // and no publication — everything after the record exists is main's answer.
  expect(counted(puts)).toEqual({ get: 1, put: 0, list: 0, delete: 0 });
  expect(await keysOf("owner")).not.toContain(`create-open:${first!.session}`);
});

it("converges on one chief when two creations for the same claim run at once", async () => {
  await switchChiefOn();

  // Straight into the creation, past `ensureChief`'s per-instance promise: the per-claim permit is
  // what serialises these, and the second reads the claim the first wrote and resumes its id.
  const start = () => runInDurableObject(owner(), (agent) => agent["startSession"]({}, "chief"));

  const puts = await countStorage();
  const answers = await Promise.all(Array.from({ length: 6 }, start));

  const ids = new Set(answers.map((answer) => ("error" in answer ? answer.error : answer.id)));

  expect([...ids]).toHaveLength(1);
  // One put and one delete between the six: the claim was written once and published once.
  expect(counted(puts)).toEqual({ get: expect.any(Number), put: 1, list: 0, delete: 1 });

  const mints = await runInDurableObject(owner(), async (_, state) => ({
    homes: [...(await state.storage.list({ prefix: "home:" })).keys()],
    opens: [...(await state.storage.list({ prefix: "create-open:" })).keys()],
  }));

  expect(mints.homes).toEqual([homeKey(asPublicId([...ids][0]!))]);
  expect(mints.opens).toEqual([]);
  expect(await ensureChief()).toEqual({ session: [...ids][0] });
}, 60_000);

it("keeps main's path, and one cached setting read, when the `chief` switch is off", async () => {
  const puts = await countStorage();
  const record = await ensureChief();

  // Main's chief: a session hosted here, recorded with the conversation it lives in.
  expect(record?.conversation).toBeDefined();
  expect(isChiefConversation(record, record?.conversation)).toBe(true);
  expect(await stored("owner", CHIEF_KEY)).toEqual(record);

  // One added read over main — the switch, cached for the instance's life — and no home, no marker
  // and no object-hosted record.
  expect(getKeysOf(puts).filter((key) => key === "settings:session-objects")).toHaveLength(1);
  expect([...(await keysOf("owner"))].filter((key) => key.startsWith("home:"))).toEqual([]);

  // The next call pays the one get it always did: the record. (Not a strict total: creating the
  // session above leaves the list store's own maintenance running on this instance.)
  puts.get.mockClear();
  puts.put.mockClear();

  expect(await ensureChief()).toEqual(record);
  expect(getKeysOf(puts).filter((key) => key === CHIEF_KEY)).toHaveLength(1);
  expect(getKeysOf(puts).filter((key) => key === "settings:session-objects")).toEqual([]);
  expect(puts.put.mock.calls.map(putKeys).flat()).not.toContain(CHIEF_KEY);
}, 60_000);

/** Run the alarm's repair pass now, as the deadline a create armed would. */
async function repairNow() {
  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });
}

it("finishes a chief creation that died after its claim, from its alarm", async () => {
  await switchChiefOn();

  // The create dies where a crash between the claim's put and the session's own object leaves it.
  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementationOnce(() =>
      Promise.resolve({ error: "the session object could not be reached" }),
    );

  // A creation that failed after its claim is answered by its record, not by `undefined`: a caller
  // that can retry (Slack's intake) must see the chief exists and take the path it takes for one,
  // and `owner`'s repair finishes it from the alarm.
  const announced = await ensureChief();

  expect(announced).toMatchObject({ session: expect.any(String) });
  expect(await ensureChief()).toEqual(announced);

  died.mockRestore();

  const claimed = await stored<ChiefRecord>("owner", CHIEF_KEY);

  expect(claimed).toEqual(announced);
  expect(claimed?.conversation).toBeUndefined();

  const id = asPublicId(claimed!.session);

  // Claimed and open, and nothing else yet: no row, no conversation.
  expect(await stored("owner", `create-open:${id}`)).toBe(CHIEF_KEY);
  expect(await conversationsOf(sessionObjectNameOf(id))).toEqual([]);
  expect((await owner().sessions()).find((row) => row.id === id)).toBeUndefined();

  // A retry answers the record it wrote — one chief, the same id — and the alarm's repair finishes
  // the creation from the claim.
  expect(await ensureChief()).toEqual(claimed);

  await repairNow();

  expect(await chiefRow(id)).toMatchObject({ id, chief: true });
  expect(await conversationsOf(sessionObjectNameOf(id))).toHaveLength(1);
  expect(await stored("owner", CHIEF_KEY)).toEqual(claimed);
  expect(await stored("owner", `create-open:${id}`)).toBeUndefined();
  expect((await list()).filter((row) => row.chief === true)).toHaveLength(1);

  // The repair adopted with a search object: the chief's claim is `{session}` and can never carry
  // one, so an open claim that resumes picks the current object — otherwise the session is adopted
  // without a shard and its transcript feed stays off for good (search-assignment.ts).
  const adopted = await runInDurableObject(
    env.AGENT.getByName(sessionObjectNameOf(id)),
    (agent) => agent["adopted"],
  );

  expect(adopted?.shard).toMatch(/^search-\d+$/);
}, 60_000);

it("finishes a chief creation that died before `begin`, from its alarm", async () => {
  await switchChiefOn();

  const stuck = vi
    .spyOn(Agent.prototype, "begin")
    .mockImplementationOnce(() => Promise.resolve({ error: "the session object is not ready" }));

  // The claim is answered (see the test above): the object adopted, the creation is open, and the
  // alarm's repair begins and publishes it.
  expect(await ensureChief()).toMatchObject({ session: expect.any(String) });

  stuck.mockRestore();

  const claimed = await stored<ChiefRecord>("owner", CHIEF_KEY);
  const id = asPublicId(claimed!.session);

  // Adopted, not begun: one conversation, no row, and the marker still open.
  expect(await conversationsOf(sessionObjectNameOf(id))).toHaveLength(1);
  expect(await stored("owner", `create-open:${id}`)).toBe(CHIEF_KEY);
  expect((await owner().sessions()).find((row) => row.id === id)).toBeUndefined();

  await repairNow();

  expect(await chiefRow(id)).toMatchObject({ id, chief: true });
  expect(await conversationsOf(sessionObjectNameOf(id))).toHaveLength(1);
  expect(await stored("owner", CHIEF_KEY)).toEqual(claimed);
  expect(await stored("owner", `create-open:${id}`)).toBeUndefined();
}, 60_000);

it("finishes a chief creation that published and died before removing its marker", async () => {
  await switchChiefOn();

  const claimed = await ensureChief();
  const id = asPublicId(claimed!.session);

  await chiefRow(id);

  // The state a crash between the publication and the marker's delete leaves: published, marker
  // still there. The repair runs the same creation again (every step is idempotent), removes the
  // marker and starts no second conversation.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`create-open:${id}`, CHIEF_KEY),
  );
  await repairNow();

  expect(await stored("owner", `create-open:${id}`)).toBeUndefined();
  expect(await conversationsOf(sessionObjectNameOf(id))).toHaveLength(1);
  expect(await stored("owner", CHIEF_KEY)).toEqual(claimed);
  expect(await ensureChief()).toEqual(claimed);
  expect((await list()).filter((row) => row.chief === true)).toHaveLength(1);
}, 60_000);

it("waits for a model before claiming a chief, and writes nothing when none can run", async () => {
  await switchChiefOn();
  await disconnectChatGPT();

  const puts = await countStorage();

  expect(await ensureChief()).toBeUndefined();
  expect(counted(puts)).toEqual({ get: expect.any(Number), put: 0, list: 0, delete: 0 });

  // Nothing was claimed, so the next call claims afresh.
  expect(await stored("owner", CHIEF_KEY)).toBeUndefined();
  expect(
    [...(await keysOf("owner"))].filter(
      (key) => key.startsWith("home:") || key.startsWith("create-open:"),
    ),
  ).toEqual([]);

  await connectChatGPT();

  expect(await ensureChief()).toMatchObject({ session: expect.any(String) });
}, 60_000);

/** The tools document one object wrote for its own conversation. */
function toolsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);
  });
}

it("briefs and titles the chief from its own flag, and refuses to rename or archive it there", async () => {
  await rename("Ada");
  await switchChiefOn();

  const record = await ensureChief();
  const id = asPublicId(record!.session);

  expect(await chiefRow(id)).toMatchObject({ id, chief: true, title: "Ada" });

  // The deep link's row is the object's own answer: marked and titled from `owner`'s records.
  const row = await SELF.fetch(`https://worker/api/sessions/${id}/row`, { headers });
  expect(row.status).toBe(200);
  expect(await row.json()).toMatchObject({ id, chief: true, title: "Ada" });

  // Archived: refused inside the object, with main's words, and the session is left alone.
  const refused = await archive(id, true);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "The chief of staff can't be archived" });

  const bodies = mockModel([() => toolCall("retitle_session", { title: "Desk" }), () => answer()]);

  await send(id, "Call yourself something else");
  expect(await requestWith(bodies, "always titled by its name")).not.toBe("");

  const turn = mockModel();

  await send(id, "Who is working on what?");
  await expect.poll(() => turn.length).toBeGreaterThanOrEqual(1);

  // The briefing, from the flag its creation wrote and the name `owner` keeps: main's text.
  expect(turn[0]).toContain("You are Ada, the owner's chief of staff.");
  expect(turn[0]).toContain("Route to orchestrators first.");
  expectDraftRule(turn[0] ?? "", "task");

  // The automatic title skips it: the sidebar's name is the setting's, never a generated title.
  await new Promise((resolve) => setTimeout(resolve, 500));

  const home = sessionObjectNameOf(id);

  const metadata = await stored<SessionMetadata>(
    home,
    sessionMetadataKey(await conversationOf(home)),
  );

  expect(metadata?.autoTitled).toBeUndefined();
  expect(metadata?.title).toBeUndefined();
  expect(metadata).toMatchObject({ chief: true });
}, 90_000);

it("names the chief the moment it is renamed, in the sidebar and in its next briefing", async () => {
  await rename("Ada");
  await switchChiefOn();

  const record = await ensureChief();
  const id = asPublicId(record!.session);

  // A first turn, so the object holds the name it was created under.
  const first = mockModel();
  await send(id, "Who is working on what?");
  await expect.poll(() => first.length).toBeGreaterThanOrEqual(1);
  expect(first[0]).toContain("You are Ada, the owner's chief of staff.");

  expect(await rename("Grace")).toMatchObject({ status: 200 });

  // The list is `owner`'s own: the chief's row is retitled from the setting it just wrote, without
  // waiting for the object to push a row built before the rename.
  expect((await chiefRow(id))?.title).toBe("Grace");

  // The next briefing, in the same object instance, carries the name `owner` pushed on the rename.
  const next = mockModel();
  await send(id, "Who is working on what?");
  await expect.poll(() => next.length).toBeGreaterThanOrEqual(1);
  expect(next[0]).toContain("You are Grace, the owner's chief of staff.");
}, 90_000);

it("renames a chief whose object cannot be told, and retitles its row anyway", async () => {
  // An older object has no `chiefNameChanged`, and a call that fails leaves the same state: the
  // rename is `owner`'s, the row is `owner`'s, and the briefing picks the name up at the object's
  // next start (stated as a version-skew limit on the PR).
  await switchChiefOn();

  const record = await ensureChief();
  const id = asPublicId(record!.session);

  expect(await chiefRow(id)).toBeDefined();

  const older = vi.spyOn(Agent.prototype, "chiefNameChanged").mockImplementation(async () => {
    throw new Error("the object predates this call");
  });

  expect(await rename("Grace")).toMatchObject({ status: 200 });
  expect((await chiefRow(id))?.title).toBe("Grace");

  older.mockRestore();
}, 90_000);

it("keeps ask_owner for the chief's workers, and takes it from every other session object's", async () => {
  // A web session in an object of its own, beside the chief: the non-chief parent.
  await owner().setSessionObjects(false, undefined, { chief: true, web: true });

  const chief = await ensureChief();
  const web = await owner().createWebSession({ model: "gpt-6-luna" });

  if ("error" in web) throw new Error(web.error);

  const spawn = async (parent: string) => {
    const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "Fix the bug", requestId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(202);

    return (await response.json<{ id: string }>()).id;
  };

  const delegated = await spawn(chief!.session);
  const nested = await spawn(web.publicId);

  // `owner` decides from its own record, not from the caller's word: the chief's child keeps
  // ask_owner (nothing removes it), and another session object's child loses it as on main.
  expect((await toolsOf(sessionObjectNameOf(delegated)))?.modelTools).toBeUndefined();
  expect((await toolsOf(sessionObjectNameOf(nested)))?.modelTools).toEqual({
    remove: ["ask_owner"],
  });

  // And the row says the chief's child is the chief's: it keeps the workspace it starts.
  await expect
    .poll(async () => (await list()).find((row) => row.id === delegated)?.parentId, {
      timeout: 20_000,
    })
    .toBe(chief!.session);

  const rows = new Map((await list()).map((row) => [row.id, row]));

  expect(rows.get(delegated)?.workspaceId).toBeDefined();
  expect(rows.get(delegated)?.workspaceId).not.toBe(rows.get(chief!.session)?.workspaceId);
}, 90_000);

it("grants the chief in its own object the draft authority for either kind of opener, and nothing to another session object", async () => {
  await owner().setSessionObjects(false, undefined, { chief: true, web: true });

  const chief = await ensureChief();
  const web = await owner().createWebSession({ model: "gpt-6-luna" });

  if ("error" in web) throw new Error(web.error);

  // The three things a `pr-owner:` claim can be: a public id of a session in an object of its own
  // (a string), a conversation id of a session `owner` hosts (a number, which is what main's own
  // `pr-owner:` holds for its own sessions), and no claim at all (a person opened it).
  const claim = (value?: string | number) =>
    runInDurableObject(owner(), async (_, state) =>
      value === undefined
        ? state.storage.delete(pullOwnerKey("octo/app", 7))
        : state.storage.put(pullOwnerKey("octo/app", 7), value),
    );

  // One batched read, whichever claim: the chief's grant is inside the read this call already
  // makes, so it costs no operation more than a non-chief caller's refusal does. Main's own chief
  // is granted a pull request opened by any session, whichever kind opened it, and this answers
  // the same way for both kinds.
  const count = async (id: string) => {
    const ops = await countStorage();
    const granted = await owner().ownerPullAuthority(id, "octo/app", 7);
    // eslint-disable-next-line no-console

    return { granted, counted: counted(ops) };
  };

  await claim("some-other-session");

  // The chief's grant is decided by the batched read alone: one get, where a non-chief caller needs
  // the parent read as well.
  expect(await count(chief!.session)).toEqual({
    granted: true,
    counted: { get: 1, put: 0, list: 0, delete: 0 },
  });
  expect(await count(web.publicId)).toEqual({
    granted: false,
    counted: { get: 2, put: 0, list: 0, delete: 0 },
  });

  await claim(4242);

  expect(await count(chief!.session)).toEqual({
    granted: true,
    counted: { get: 1, put: 0, list: 0, delete: 0 },
  });
  expect(await count(web.publicId)).toEqual({
    granted: false,
    counted: { get: 1, put: 0, list: 0, delete: 0 },
  });

  await claim();

  expect(await count(chief!.session)).toEqual({
    granted: false,
    counted: { get: 1, put: 0, list: 0, delete: 0 },
  });
}, 60_000);

it("creates nothing beside a record an older owner wrote, and nothing when a session object drops the flag", async () => {
  // An older `owner` reading a `{session}` record: it is a record, so the chief exists — no second
  // mint, no write, and Slack's merged retryable refusal answers for it (test/slack-chief.test.ts).
  await switchChiefOn();

  const first = await ensureChief();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(CHIEF_KEY, { session: first!.session } satisfies ChiefRecord),
  );

  const puts = await countStorage();

  expect(await ensureChief()).toEqual({ session: first!.session });
  expect(counted(puts)).toEqual({ get: 1, put: 0, list: 0, delete: 0 });
  expect(await stored("owner", `create-open:${first!.session}`)).toBeUndefined();

  // A session object that does not record the flag (an older object, in the first minutes after a
  // deploy): `begin` answers without it, so the creation refuses to publish a chief that would not
  // know it is one, and leaves the marker open for the repair.
  await owner().setSessionObjects(false);
  await runInDurableObject(owner(), (_, state) => state.storage.delete(CHIEF_KEY));
  await switchChiefOn();

  const older = vi.spyOn(Agent.prototype, "begin").mockImplementationOnce(async function (
    this: Agent,
  ) {
    const adopted = this["adopted"];

    // The answer an object built before the field existed gives: begun, and no `chief`.
    return { ok: true as const, publicId: adopted?.publicId ?? "" };
  });

  // The claim is answered, so Slack's intake takes the chief-in-an-object path and is told to retry
  // (503); the creation stays open until the object answers as this build does.
  expect(await ensureChief()).toMatchObject({ session: expect.any(String) });

  older.mockRestore();

  const claimed = await stored<ChiefRecord>("owner", CHIEF_KEY);
  const id = asPublicId(claimed!.session);

  // Nothing was published: no row, no marker gone, and the record names no conversation.
  expect(await stored("owner", `create-open:${id}`)).toBe(CHIEF_KEY);
  expect((await list()).find((row) => row.id === id)).toBeUndefined();

  // A repair that cannot finish says which creation it was for: the chief's marker is its own key,
  // so the log names it rather than a `create-open:` value nothing else would explain.
  const failed = vi.spyOn(Agent.prototype, "begin").mockImplementation(async () => {
    throw new Error("storage unavailable");
  });

  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});

  await repairNow();

  failed.mockRestore();
  expect(warned.mock.calls.map((call) => JSON.stringify(call)).join("\n")).toContain(
    '"claim":"chief:session"',
  );
  warned.mockRestore();

  // The object answers as this build does: the repair finishes the same creation, same id, flag
  // recorded — and the chief now knows it is one.
  await repairNow();

  expect(await chiefRow(id)).toMatchObject({ id, chief: true });
  expect(await stored("owner", `create-open:${id}`)).toBeUndefined();
  expect(await stored("owner", CHIEF_KEY)).toEqual(claimed);

  const home = sessionObjectNameOf(id);

  expect(
    await stored<SessionMetadata>(home, sessionMetadataKey(await conversationOf(home))),
  ).toMatchObject({ chief: true });
}, 90_000);
