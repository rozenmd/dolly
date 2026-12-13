import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi, beforeEach } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { OwnerServices } from "../src/owner-services";
import { mintObjectSessionId, mintPublicId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { remoteParentKey } from "../src/session-facts";
import { GitHubThreads, type GitHubThreadRecord } from "../src/github-inbox";
import { IssuesToolInput } from "../src/issues-tool";
import { CONNECTIONS_TOOL_REFUSAL } from "../src/connections-tool";
import { Snapshot } from "../src/transcript";
import { sessionObjectNameOf } from "./session-id";
import { answer, messageText, prepare, toolCall, type ToolArguments } from "./parity";
import "./meta";
import { mockFetch } from "./titles";
import { Agent } from "../src/agent";

type CallerIdentity =
  | { readonly at: "argument"; readonly index: number }
  | { readonly at: "field"; readonly field: string }
  | { readonly at: "none" };

type OwnerCall = {
  readonly rpc: string;

  readonly seam?: string;
  readonly caller: CallerIdentity;

  readonly slackOnly?: boolean;
  readonly webOnly?: boolean;
};

const OWNER_CALLS: readonly OwnerCall[] = [
  { rpc: "ownerCredential", seam: "credential", caller: { at: "none" } },
  { rpc: "ownerRefreshCredential", seam: "refresh", caller: { at: "none" } },
  { rpc: "ownerConnected", seam: "connected", caller: { at: "none" } },
  { rpc: "ownerDefaults", seam: "defaults", caller: { at: "none" } },
  { rpc: "ownerClaudeTransport", seam: "claudeTransport", caller: { at: "none" } },
  { rpc: "ownerSecrets", seam: "secrets", caller: { at: "none" } },

  { rpc: "chiefSettings", caller: { at: "none" } },
  { rpc: "ownerGitHub", seam: "github", caller: { at: "none" } },
  { rpc: "ownerAutomations", seam: "automations", caller: { at: "argument", index: 0 } },
  { rpc: "ownerMcp", seam: "mcp", caller: { at: "argument", index: 0 } },
  { rpc: "ownerMcpRefresh", seam: "mcpRefresh", caller: { at: "argument", index: 0 } },
  { rpc: "ownerCoauthor", seam: "coauthor", caller: { at: "none" } },
  { rpc: "ownerRowOrigin", seam: "rowOrigin", caller: { at: "argument", index: 0 } },
  { rpc: "ownerRowPull", seam: "rowPull", caller: { at: "argument", index: 0 } },

  { rpc: "ownerPullAuthority", caller: { at: "argument", index: 0 } },

  { rpc: "ownerSlackReply", caller: { at: "argument", index: 0 }, slackOnly: true },
  { rpc: "ownerSlackWorking", caller: { at: "argument", index: 0 }, slackOnly: true },
  { rpc: "ownerSlackPrepare", caller: { at: "argument", index: 0 }, slackOnly: true },
  { rpc: "ownerSlackEnabled", caller: { at: "argument", index: 0 }, slackOnly: true },

  { rpc: "ownsChild", caller: { at: "argument", index: 0 } },

  { rpc: "publishRemote", caller: { at: "none" } },
  { rpc: "childReport", caller: { at: "field", field: "childPublicId" } },
  { rpc: "createChildForSessionObject", caller: { at: "field", field: "parentPublicId" } },
  { rpc: "remoteChildDeliver", caller: { at: "argument", index: 0 } },
  { rpc: "deliverFrom", caller: { at: "argument", index: 0 } },
  { rpc: "remoteChildStatus", caller: { at: "argument", index: 0 } },
  { rpc: "remoteChildStop", caller: { at: "argument", index: 0 } },

  { rpc: "statusFrom", caller: { at: "argument", index: 0 } },

  { rpc: "waitFrom", caller: { at: "argument", index: 0 } },

  { rpc: "cancelFrom", caller: { at: "argument", index: 0 } },
  { rpc: "recordsChild", caller: { at: "argument", index: 0 } },
  { rpc: "sessionFacts", caller: { at: "field", field: "publicId" } },
  { rpc: "githubPrompt", caller: { at: "argument", index: 0 } },
  { rpc: "githubHandoff", caller: { at: "argument", index: 0 } },
  { rpc: "githubReviewEnded", caller: { at: "argument", index: 0 } },
  { rpc: "childRunFailed", caller: { at: "field", field: "childPublicId" } },
  { rpc: "pullOwned", caller: { at: "field", field: "sessionPublicId" } },

  { rpc: "ownerConnections", caller: { at: "argument", index: 0 }, webOnly: true },
  { rpc: "ownerPublicBaseUrl", caller: { at: "argument", index: 0 } },
  { rpc: "ownerResolvePapercuts", caller: { at: "argument", index: 0 } },
  { rpc: "ownerPapercut", caller: { at: "field", field: "worker" } },
  { rpc: "selfQueryFor", caller: { at: "field", field: "caller" } },
];

type TrackerCall = {
  readonly rpc: string;
  readonly caller: { readonly at: "field"; readonly field: string } | { readonly at: "none" };
};

const TRACKER_CALLS: readonly TrackerCall[] = [
  { rpc: "issuesAccess", caller: { at: "field", field: "actor" } },

  { rpc: "createIssue", caller: { at: "field", field: "author" } },
  { rpc: "updateIssue", caller: { at: "field", field: "by" } },
  { rpc: "addComment", caller: { at: "field", field: "author" } },
  { rpc: "createEpic", caller: { at: "field", field: "author" } },
  { rpc: "updateEpic", caller: { at: "field", field: "by" } },

  { rpc: "settings", caller: { at: "none" } },
  { rpc: "listProjects", caller: { at: "none" } },
  { rpc: "resolve", caller: { at: "none" } },
  { rpc: "announceProjects", caller: { at: "none" } },
  { rpc: "getIssue", caller: { at: "none" } },
  { rpc: "listIssues", caller: { at: "none" } },
  { rpc: "linkPull", caller: { at: "none" } },
  { rpc: "unlinkPull", caller: { at: "none" } },

  { rpc: "linkSession", caller: { at: "none" } },
];

const TRACKER_IDENTITY_CALLS = TRACKER_CALLS.filter((call) => call.caller.at === "field");

const TRACKER_IDENTITY_FIELDS = TRACKER_IDENTITY_CALLS.map((call) =>
  call.caller.at === "field" ? call.caller.field : "",
);

const SEAM_CALLS = OWNER_CALLS.filter((call) => call.seam !== undefined);

const SEAM_METHODS = SEAM_CALLS.map((call) => call.seam).sort();

const CHILD_CALLS = new Set(["sessionFacts", "ownerMcp", "recordsChild"]);

const GITHUB_ONLY = new Set(["githubPrompt", "githubHandoff", "githubReviewEnded"]);

const CALLER_RPCS = OWNER_CALLS.flatMap((call) =>
  call.caller.at === "none" || call.slackOnly === true || call.webOnly === true ? [] : [call.rpc],
).sort();

function seamMethods(services: OwnerServices) {
  return Object.keys(services).sort();
}

const MODEL = "gpt-6-luna";

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

beforeEach(async (context) => {
  if (context.task.meta.home !== "session-object") return;

  await prepare("session-object");
});

it("lists every RPC a session object makes to owner, and the seam is exactly that list", async () => {
  const publicId = mintPublicId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  expect(
    await runInDurableObject(stub, (agent: Agent) => seamMethods(agent["remoteOwnerServices"]())),
  ).toEqual(SEAM_METHODS);

  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), (agent: Agent) =>
      seamMethods(agent["localOwnerServices"]()),
    ),
  ).toEqual(SEAM_METHODS);

  expect(new Set(SEAM_METHODS).size).toBe(SEAM_METHODS.length);

  for (const seam of ["mcp", "mcpRefresh", "rowOrigin", "rowPull", "automations"]) {
    expect(SEAM_METHODS).toContain(seam);
  }
});

it("offers no issues tool field a model could use to name a session or its parent", () => {
  const fields = Object.keys(IssuesToolInput.fields);

  for (const field of TRACKER_IDENTITY_FIELDS) expect(fields).not.toContain(field);

  for (const field of ["session", "sessionId", "parent", "parentId", "actor", "author", "by"])
    expect(fields).not.toContain(field);
});

it("refuses to adopt as a session the object is not, and writes nothing", async () => {
  const publicId = mintPublicId();
  const name = sessionObjectNameOf(publicId);
  const other = mintPublicId();
  const stub = env.AGENT.getByName(name);

  expect(
    await stub.adopt({ publicId: other, spawnKey: crypto.randomUUID(), model: MODEL }),
  ).toEqual({ error: `This object is ${name}, not session-${other}` });

  expect(await keys(name)).toEqual([]);
  expect(await conversations(name)).toEqual([]);

  expect(
    await stub.adopt({ publicId: "not-an-id", spawnKey: crypto.randomUUID(), model: MODEL }),
  ).toEqual({ error: `This object is ${name}, not session-not-an-id` });
  expect(await keys(name)).toEqual([]);
  expect(await conversations(name)).toEqual([]);
});

it("refuses a review end from a session object its thread record does not name", async () => {
  const thread = `review:octo/app#7@${"a".repeat(40)}`;

  const host = await adoptedSession();
  const stranger = await adoptedSession();

  await recordReviewThread(thread, host.publicId);

  await recordReviewThread(`review:octo/app#7@${"b".repeat(40)}`, mintPublicId(), thread);

  const rpc = vi.spyOn(Agent.prototype, "githubReviewEnded");
  const nudged = vi.spyOn(Agent.prototype, "nudgeReview");

  const strangerCaller = await runInDurableObject(stranger.stub, async (agent: Agent) => {
    const own = agent["callerName"]();

    return {
      caller: own,
      refused: await agent["env"].AGENT.getByName("owner").githubReviewEnded(own, thread),
    };
  });

  expect(strangerCaller.refused).toEqual({ ok: false });
  expect(nudged.mock.calls).toEqual([]);

  const hostCaller = await runInDurableObject(host.stub, async (agent: Agent) => {
    await agent["notifyReviewEnded"](thread, "identity-review-ended");

    return agent["callerName"]();
  });

  expect(rpc.mock.calls.map(([caller]) => caller)).toEqual([strangerCaller.caller, hostCaller]);

  expect(nudged.mock.calls).toHaveLength(1);
});

it(
  "names its own public id when an owner turn lists connections",
  { meta: { home: "session-object" } },
  async () => {
    const owner = env.AGENT.getByName("owner");
    await owner.setSessionObjects(false, undefined, { web: true });
    const created = await owner.createWebSession({ model: MODEL, requestId: crypto.randomUUID() });

    if ("error" in created) throw new Error(created.error);
    const unaffiliated = await adoptedSession();
    expect(await owner.ownerConnections(unaffiliated.publicId, { action: "list" })).toEqual({
      error: CONNECTIONS_TOOL_REFUSAL,
    });

    const rpc = vi.spyOn(Agent.prototype, "ownerConnections");
    mockFetch(async (_, init) => {
      const { lastOutput } = await modelRequest(init);

      return lastOutput === undefined ? toolCall("connections", { action: "list" }) : answer(NOTED);
    });

    await home(created.publicId).prompt(created.publicId, "List connections", crypto.randomUUID());
    await expect
      .poll(() => rpc.mock.calls, { timeout: 8_000 })
      .toEqual([[created.publicId, { action: "list" }]]);
  },
);

const DRIVE = "Identity drive: pass another session's id to every tool that takes one";

const NOTED = "Noted";

it(
  "names its own id, never another session's, on every call its tools make to owner",
  { meta: { home: "session-object" }, timeout: 180_000 },
  async () => {
    const owner = env.AGENT.getByName("owner");

    await runInDurableObject(owner, (_, state) =>
      state.storage.put("github:connected", {
        app: { id: 42, slug: "dolly-test", pem: "test-pem", owner: { login: "example" } },
      }),
    );

    const bId = await sibling(owner);

    await settled(home(bId), bId);
    await expect
      .poll(async () => (await owner.remoteFact(bId))?.running, { timeout: 20_000 })
      .toBe(false);

    const unpublished = await unpublishedSibling(owner, bId);

    const observed = watch();

    const aId = await drive(owner, DRIVE, bId, unpublished);

    await expect
      .poll(async () => (await owner.remoteFact(aId))?.running, { timeout: 20_000 })
      .toBe(false);

    const childId = (await spawnedBy(home(aId)))[0];

    if (childId === undefined) throw new Error("A spawned no child, so its spawn path did not run");

    await settled(home(childId), childId);
    await expect
      .poll(async () => (await owner.remoteFact(childId))?.running, { timeout: 20_000 })
      .toBe(false);

    const beforeAlone = observed.counts();
    const factsSeq = (await owner.remoteFact(aId))?.seq ?? 0;

    const beforeWait = observed.remoteChildStatus().length;

    await runInDurableObject(home(aId), async (agent: Agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("A adopted no session");

      await agent["ciWaiter"].waitFor(
        adopted.conversation,
        { kind: "session_turn", session_id: childId, timeout_minutes: 5 },
        BACKGROUND_CONTEXT,
      );
    });

    await runInDurableObject(home(aId), async (agent: Agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("A adopted no session");

      await agent["ciWaiter"].waitFor(
        adopted.conversation,
        { kind: "session_turn", session_id: bId, timeout_minutes: 5 },
        BACKGROUND_CONTEXT,
      );
    });

    const waited = observed.remoteChildStatus().slice(beforeWait);

    expect(waited.some((call) => call.target === childId)).toBe(true);
    expect(waited.filter((call) => call.caller !== aId)).toEqual([]);

    const local = await runInDurableObject(home(aId), async (agent: Agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("A adopted no session");

      agent["remoteFactsChanged"]();

      const ownsB = await agent["spawnedByThis"](bId);

      agent["adopted"] = { ...adopted, begun: false };
      await agent["healPublication"]();

      await agent["reportRunFailed"]("identity-run", "the run failed");

      agent["pullOwnedClaims"].set("example/project#8", {
        repository: "example/project",
        number: 8,
        branch: "dolly/session-a",
        attempts: 0,
        at: Date.now(),
      });
      await agent["flushPullOwned"]();

      await agent["ownerServices"].mcp();
      await agent["ownerServices"].mcpRefresh("linear", {
        serverId: "server-1",
        epoch: 1,
        serverUrl: "https://mcp.example/sse",
      });

      await agent["ownerServices"].automations({ action: "list" }).catch(() => undefined);
      await agent["ownerServices"].rowOrigin();
      await agent["ownerServices"].rowPull({ repository: "example/project", number: 8 });

      return { ownsB };
    });

    await expect
      .poll(async () => (await owner.remoteFact(aId))?.seq ?? 0, { timeout: 10_000 })
      .toBeGreaterThan(factsSeq);

    expect(await home(aId).sessionRow(bId)).toBeUndefined();
    expect((await home(aId).sessionRow(aId))?.id).toBe(aId);

    const results = await toolResults(home(aId), aId);

    expect(observed.deliverFrom()).toContainEqual({ caller: aId, target: unpublished });
    expect(results).toContainEqual({
      tool: "send_to_session",
      text: expect.stringContaining(`No task/session with id \`${unpublished}\``),
    });
    expect(results.some((result) => result.tool === "dolly" && result.text.includes(bId))).toBe(
      true,
    );

    expect(observed.with(bId)).toEqual([]);
    expect(observed.with(unpublished)).toEqual([]);

    expect(observed.with(aId).sort()).toEqual(CALLER_RPCS.filter((rpc) => !GITHUB_ONLY.has(rpc)));

    for (const [rpc, seen] of Object.entries(observed.byRpc()))
      if (!CHILD_CALLS.has(rpc))
        expect({ rpc, named: seen.filter((caller) => caller !== aId) }).toEqual({ rpc, named: [] });

    for (const [rpc, seen] of Object.entries(observed.byRpc()))
      expect({
        rpc,
        since: seen.slice(beforeAlone[rpc] ?? 0).filter((caller) => caller !== aId),
      }).toEqual({ rpc, since: [] });

    expect(
      [...CHILD_CALLS]
        .filter((rpc) => (observed.byRpc()[rpc]?.length ?? 0) > (beforeAlone[rpc] ?? 0))
        .sort(),
    ).toEqual([...CHILD_CALLS].sort());

    expect(new Set(observed.callers())).toEqual(new Set([aId, childId]));

    expect(local.ownsB).toBe(false);
  },
);

it(
  "names the sending session, not a published worker that receives its message",
  { meta: { home: "session-object" }, timeout: 60_000 },
  async () => {
    const owner = env.AGENT.getByName("owner");
    const recipient = await sibling(owner);
    await settled(home(recipient), recipient);
    await expect
      .poll(async () => (await owner.remoteFact(recipient))?.running, { timeout: 20_000 })
      .toBe(false);

    const rpc = vi.spyOn(Agent.prototype, "deliverFrom");
    const facts = vi.spyOn(Agent.prototype, "sessionFacts");
    const prompt = "Send a greeting to the published worker";
    const message = "Hello from another session";

    mockFetch(async (_, init) => {
      const { lastUser, lastOutput } = await modelRequest(init);

      return lastUser.includes(prompt) && lastOutput === undefined
        ? toolCall("send_to_session", { id: recipient, message })
        : answer(NOTED);
    });

    const sender = await sibling(owner, prompt);

    await expect
      .poll(() => home(recipient).transcript(recipient), { timeout: 20_000 })
      .toContain(message);
    await settled(home(recipient), recipient);
    await settled(home(sender), sender);

    expect(rpc.mock.calls.map(([caller, target]) => [caller, target])).toEqual([
      [sender, recipient],
    ]);
    await expect
      .poll(() => new Set(facts.mock.calls.map(([input]) => input.publicId)), { timeout: 20_000 })
      .toEqual(new Set([sender, recipient]));
  },
);

async function unpublishedSibling(owner: DurableObjectStub<Agent>, sibling: string) {
  const publicId = mintObjectSessionId();

  await runInDurableObject(owner, async (_, state) => {
    const parent = await state.storage.get<string>(remoteParentKey(sibling));

    if (parent === undefined) throw new Error("the sibling has no recorded parent");

    await state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
    });
  });

  expect(await owner.remoteFact(publicId)).toBeUndefined();

  return publicId;
}

async function sibling(
  owner: DurableObjectStub<Agent>,
  content = "Sibling task, hosted on its own",
) {
  const parent = await owner.createSession({});

  if (!("id" in parent)) throw new Error("owner could not create a session");

  const spawned = await owner.spawnChild(parent.id, {
    content,
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

async function drive(
  owner: DurableObjectStub<Agent>,
  content: string,
  bId: string,
  unpublished: string,
) {
  const parent = await owner.createSession({});

  if (!("id" in parent)) throw new Error("owner could not create a session");

  const parentAddress = String(
    await runInDurableObject(owner, (_, state) => state.storage.get(`session:${parent.id}`)),
  );

  const queue: ((ids: { readonly childId: string }) => {
    readonly name: string;
    readonly arguments: ToolArguments;
  })[] = [
    () => ({
      name: "spawn_task",
      arguments: { prompt: `Say hi. This text names ${bId}.`, mode: "ask" },
    }),
    ({ childId }) => ({
      name: "send_to_session",
      arguments: { id: childId, message: "Go on" },
    }),
    ({ childId }) => ({ name: "task_status", arguments: { taskId: childId } }),
    ({ childId }) => ({ name: "cancel_task", arguments: { taskId: childId } }),

    () => ({ name: "task_status", arguments: { taskId: bId } }),
    () => ({ name: "cancel_task", arguments: { taskId: bId } }),

    () => ({ name: "cancel_task", arguments: { taskId: mintPublicId() } }),
    () => ({
      name: "send_to_session",
      arguments: { id: parentAddress, message: "Report to my parent" },
    }),

    () => ({
      name: "send_to_session",
      arguments: { id: unpublished, message: "Reach the other session" },
    }),
    () => ({ name: "dolly", arguments: { action: "read_session", session: bId } }),
    () => ({ name: "papercuts", arguments: { action: "log", message: "Identity drive papercut" } }),
    () => ({ name: "papercuts", arguments: { action: "resolve", id: bId } }),

    () => ({
      name: "github",
      arguments: {
        operation: {
          action: "mark_pull_request_ready",
          repository: "example/project",
          number: 1,
        },
      },
    }),
  ];

  let next = 0;

  let childId = "";

  mockFetch(async (_input, init) => {
    const { lastUser, lastOutput } = await modelRequest(init);

    if (!lastUser.includes(content)) return answer(NOTED);

    childId = /Spawned task `([^`]+)`/.exec(lastOutput ?? "")?.[1] ?? childId;

    const step = queue[next];

    next += 1;

    if (step === undefined) return answer("All done");

    const { name, arguments: args } = step({ childId });

    return toolCall(name, args);
  });

  const spawned = await owner.spawnChild(parent.id, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  await settled(home(spawned.id), spawned.id);

  return spawned.id;
}

function watch() {
  const first = {
    ownerPublicBaseUrl: vi.spyOn(Agent.prototype, "ownerPublicBaseUrl"),
    ownerResolvePapercuts: vi.spyOn(Agent.prototype, "ownerResolvePapercuts"),
    ownerAutomations: vi.spyOn(Agent.prototype, "ownerAutomations"),
    ownerMcp: vi.spyOn(Agent.prototype, "ownerMcp"),
    ownerMcpRefresh: vi.spyOn(Agent.prototype, "ownerMcpRefresh"),
    ownerRowOrigin: vi.spyOn(Agent.prototype, "ownerRowOrigin"),
    ownerRowPull: vi.spyOn(Agent.prototype, "ownerRowPull"),
    ownerPullAuthority: vi.spyOn(Agent.prototype, "ownerPullAuthority"),
    ownsChild: vi.spyOn(Agent.prototype, "ownsChild"),
    recordsChild: vi.spyOn(Agent.prototype, "recordsChild"),
    deliverFrom: vi.spyOn(Agent.prototype, "deliverFrom"),
    remoteChildDeliver: vi.spyOn(Agent.prototype, "remoteChildDeliver"),
    remoteChildStatus: vi.spyOn(Agent.prototype, "remoteChildStatus"),
    remoteChildStop: vi.spyOn(Agent.prototype, "remoteChildStop"),
    statusFrom: vi.spyOn(Agent.prototype, "statusFrom"),
    waitFrom: vi.spyOn(Agent.prototype, "waitFrom"),
    cancelFrom: vi.spyOn(Agent.prototype, "cancelFrom"),
    githubPrompt: vi.spyOn(Agent.prototype, "githubPrompt"),
    githubHandoff: vi.spyOn(Agent.prototype, "githubHandoff"),
    githubReviewEnded: vi.spyOn(Agent.prototype, "githubReviewEnded"),
  };

  const childReport = vi.spyOn(Agent.prototype, "childReport");
  const createChild = vi.spyOn(Agent.prototype, "createChildForSessionObject");
  const sessionFacts = vi.spyOn(Agent.prototype, "sessionFacts");
  const childRunFailed = vi.spyOn(Agent.prototype, "childRunFailed");
  const pullOwned = vi.spyOn(Agent.prototype, "pullOwned");
  const ownerPapercut = vi.spyOn(Agent.prototype, "ownerPapercut");
  const selfQueryFor = vi.spyOn(Agent.prototype, "selfQueryFor");

  const field = {
    childReport: () => childReport.mock.calls.map(([input]) => input.childPublicId),
    createChildForSessionObject: () =>
      createChild.mock.calls.map(([input]) => input.parentPublicId),
    sessionFacts: () => sessionFacts.mock.calls.map(([input]) => input.publicId),
    childRunFailed: () => childRunFailed.mock.calls.map(([input]) => input.childPublicId),
    pullOwned: () => pullOwned.mock.calls.map(([input]) => input.sessionPublicId),

    ownerPapercut: () =>
      ownerPapercut.mock.calls.flatMap(([call]) =>
        call.action === "log" || call.action === "logOnce" || call.action === "recordToolFailure"
          ? [call.worker]
          : [],
      ),
    selfQueryFor: () => selfQueryFor.mock.calls.map(([input]) => input.caller),
  };

  const positional = () =>
    Object.fromEntries(
      Object.entries(first).map(([rpc, spy]) => [rpc, spy.mock.calls.map(([value]) => value)]),
    );

  expect([...Object.keys(first), ...Object.keys(field)].sort()).toEqual(CALLER_RPCS);

  const byRpc = () => ({
    ...positional(),
    ...Object.fromEntries(Object.entries(field).map(([rpc, read]) => [rpc, read()])),
  });

  return {
    byRpc,

    counts: () =>
      Object.fromEntries(Object.entries(byRpc()).map(([rpc, seen]) => [rpc, seen.length])),

    deliverFrom: () => first.deliverFrom.mock.calls.map(([caller, target]) => ({ caller, target })),

    remoteChildStatus: () =>
      first.remoteChildStatus.mock.calls.map(([caller, target]) => ({ caller, target })),

    with: (id: string) =>
      Object.entries(byRpc()).flatMap(([rpc, seen]) => (seen.includes(id) ? [rpc] : [])),

    callers: () => Object.values(byRpc()).flat(),
  };
}

async function spawnedBy(stub: DurableObjectStub<Agent>) {
  const keys = await runInDurableObject(stub, async (_, state) => [
    ...(await state.storage.list({ prefix: "child-parent:" })).keys(),
  ]);

  return keys.map((key) => key.slice("child-parent:".length));
}

function home(publicId: string) {
  return env.AGENT.getByName(sessionObjectNameOf(publicId));
}

async function adoptedSession() {
  const publicId = mintPublicId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));
  const adopted = await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  if ("error" in adopted) throw new Error(`adoption refused: ${adopted.error}`);

  return { publicId, stub };
}

function recordReviewThread(thread: string, publicId: string, waitingOn?: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), (agent: Agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);
      const record: GitHubThreadRecord = { publicId, events: {} };

      if (waitingOn !== undefined) record.previous = waitingOn;

      state.threads[thread] = record;
    }, BACKGROUND_CONTEXT),
  );
}

async function toolResults(stub: DurableObjectStub<Agent>, publicId: string) {
  const text = await stub.transcript(publicId);

  if (text === undefined) throw new Error(`no transcript for ${publicId}`);

  const snapshot = Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));

  return snapshot.entries
    .flatMap((entry) => entry.model ?? [])
    .flatMap((message) =>
      message.role === "toolResult"
        ? [{ tool: message.toolName ?? "", text: messageText(message) }]
        : [],
    );
}

async function settled(stub: DurableObjectStub<Agent>, publicId: string) {
  await expect
    .poll(
      async () => {
        const text = await stub.transcript(publicId);

        if (text === undefined) return "no transcript";

        const snapshot = Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));
        const model = snapshot.entries.flatMap((entry) => entry.model ?? []);

        return model.at(-1)?.role ?? "empty";
      },
      { timeout: 60_000, interval: 100 },
    )
    .toBe("assistant");
}

async function modelRequest(init: RequestInit | undefined) {
  const request = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ input: Schema.Array(Schema.Unknown) })),
  )(await new Response(init?.body).text());

  const users = request.input.flatMap((item) =>
    Option.toArray(
      Schema.decodeUnknownOption(
        Schema.Struct({ role: Schema.Literal("user"), content: Schema.Unknown }),
      )(item),
    ),
  );

  const outputs = request.input.flatMap((item) =>
    Option.toArray(
      Schema.decodeUnknownOption(
        Schema.Struct({ type: Schema.Literal("function_call_output"), output: Schema.String }),
      )(item),
    ),
  );

  return {
    lastUser: JSON.stringify(users.at(-1)?.content ?? ""),
    lastOutput: outputs.at(-1)?.output,
  };
}

function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function conversations(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent: Agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}
