import { expect, it, vi } from "vite-plus/test";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Agent } from "../src/agent";
import { AutomationIndex } from "../src/automations";
import { AUTOMATION_TOOL_REFUSAL } from "../src/automation-tool";
import { parseSessionMessage } from "../src/child-report-message";
import { Snapshot } from "../src/transcript";
import { homeKey } from "../src/session-home";
import { remoteParentKey } from "../src/session-facts";
import { sessionOriginKey } from "../src/session-origin";
import type { PublicSessionId } from "../src/session-id";
import {
  expiredCredential,
  forEachHome,
  Home,
  messageText,
  prepare,
  scripted,
  type Observation,
} from "./parity";

forEachHome(
  "a papercut logged by a worker lands in owner's store",
  async (home) => {
    home.script(
      scripted([
        {
          call: {
            name: "papercuts",
            arguments: () => ({
              action: "log",
              message: "Parity scenario: a worker logged this papercut",
              area: "repo-tooling",
            }),
          },
        },
        { say: "Logged" },
      ]),
    );

    await home.start("Log a papercut", { answer: "Logged" });

    return {
      results: await toolFacts(home),
      ownerPapercuts: (await home.ownerView()).papercuts,
    };
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([
        { tool: "papercuts", isError: false, text: '{"id":"<id>"}' },
      ]);
      expect(observation.ownerPapercuts).toEqual([
        {
          message: "Parity scenario: a worker logged this papercut",
          resolved: false,
          area: "repo-tooling",
        },
      ]);
    },
  },
);

forEachHome(
  "an expired OAuth credential is refreshed by the run",
  async (home) => {

    await expiredCredential();

    const model = scripted([{ say: "Answered on a refreshed credential" }]);

    home.script(async (input, init) => {
      const request = new Request(input, init);
      const headers = request.headers;

      if (request.url === "https://auth.openai.com/api/accounts/oauth/token")
        return Response.json({
          access_token: "rotated-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
        });

      if (headers.get("authorization") !== "Bearer rotated-access")
        return Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 });

      return model(input, init);
    });

    await home.start("Answer on the stored credential");

    const credential = (await home.ownerView()).credentials.openai;

    return {
      answers: await home.answers(),
      failures: (await home.messages())
        .filter((message) => message.stopReason === "error")
        .map((message) => message.errorMessage ?? ""),
      credential:
        credential === undefined
          ? null
          : {
                                                                                                 
              rotated:
                credential.access === "rotated-access" && credential.refresh === "rotated-refresh",
              usable: credential.expires > Date.now(),
            },
    };
  },
  {

    baseline: (observation) => {
      expect(observation.answers).toEqual(["Answered on a refreshed credential"]);
      expect(observation.failures).toEqual([]);
      expect(observation.credential).toEqual({ rotated: true, usable: true });
    },
  },
);

forEachHome(
  "retitle_session moves the session's sidebar row title in owner",
  async (home) => {
    home.script(
      scripted([
        {
          call: { name: "retitle_session", arguments: () => ({ title: "Parity title" }) },
        },
        { say: "Renamed" },
      ]),
    );

    await home.start("Name this session", { answer: "Renamed" });

    const row = await home.row((settled) => settled.title === "Parity title");

    return {

      results: (await home.toolResults()).map(({ tool, isError }) => ({ tool, isError })),
      title: row.title,
    };
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([{ tool: "retitle_session", isError: false }]);
      expect(observation.title).toBe("Parity title");
    },
  },
);

forEachHome(
  "write_file and read_file use the session's own sandbox",
  async (home) => {
    home.script(
      scripted([
        { say: "Ready" },
        {
          call: {
            name: "write_file",
            arguments: () => ({ path: "notes.txt", content: "parity\n" }),
          },
        },
        { call: { name: "read_file", arguments: () => ({ path: "notes.txt" }) } },
        { say: "Written" },
      ]),
    );

    await home.start("Say ready", { answer: "Ready" });

    const own = await home.fakeSandbox(home.sandboxName());
    const parent = await home.fakeSandbox(await home.parentConversation());

    await home.prompt("Write and read notes.txt", { answer: "Written" });

    return {
      results: await toolFacts(home),
      ownSandbox: await Home.sandboxFile(own, "/workspace/notes.txt"),
      parentSandbox: await Home.sandboxFile(parent, "/workspace/notes.txt"),
    };
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([
        {
          tool: "write_file",
          isError: false,
          text: '{"path":"/workspace/notes.txt","created":true,"added":1,"removed":0}',
        },
        { tool: "read_file", isError: false, text: "parity\n" },
      ]);
      expect(observation.ownSandbox).toBe("parity\n");
      expect(observation.parentSandbox).toBeNull();
    },
  },
);

forEachHome(
  "a worker's report reaches its parent's transcript",
  async (home) => {
    home.script(
      scripted([
        {
          call: {
            name: "send_to_session",

            arguments: () => ({
              id: home.parentConversationId,
              message: "Parity report from the worker",
            }),
          },
        },
        { say: "Reported" },
      ]),
    );

    await home.start("Report back to your parent", { answer: "Reported" });

    return {

      results: (await home.toolResults()).map(({ tool, isError }) => ({ tool, isError })),
      messages: await parentMessages(home),
    };
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([{ tool: "send_to_session", isError: false }]);
      expect(observation.messages).toEqual([
        {
          kind: "report",
          failed: false,
          fromSelf: true,
          text: "Parity report from the worker",
          evidence: expect.stringContaining("evidence for"),
        },
      ]);
    },
  },
);

forEachHome(
  "a worker cannot use the automations tool",
  async (home) => {
    home.script(
      scripted([
        { call: { name: "automations", arguments: () => ({ action: "list" }) } },
        { say: "Refused" },
      ]),
    );

    await home.start("List the automations", { answer: "Refused" });

    return { results: await toolFacts(home) };
  },
  {
    baseline: (observation) => {
      expect(observation.results).toEqual([
        {
          tool: "automations",
          isError: true,
          text: expect.stringContaining(AUTOMATION_TOOL_REFUSAL),
        },
      ]);
    },
  },
);

forEachHome(
  "a web-started session's tools work the same in either home",
  async (home) => {
    home.script(
      scripted([
        {
          call: { name: "retitle_session", arguments: () => ({ title: "Parity web title" }) },
        },
        { say: "Renamed" },
      ]),
    );

    await home.startWeb("Name this session", { answer: "Renamed" });

    const row = await home.row((settled) => settled.title === "Parity web title");

    return {
                                                                                                    
      results: await toolFacts(home),
      title: row.title,
    };
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([
        {
          tool: "retitle_session",
          isError: false,
          text: expect.stringContaining("Parity web title"),
        },
      ]);
      expect(observation.title).toBe("Parity web title");
    },
  },
);

it("refuses an automations claim owner cannot confirm", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  home.script(scripted([{ say: "Ready" }]));

  await home.start("Say ready", { answer: "Ready" });

  expect(await home.owner.ownerAutomations(home.publicId, { action: "list" })).toEqual({
    refused: AUTOMATION_TOOL_REFUSAL,
  });

  expect(await home.owner.ownerAutomations(home.parent, { action: "list" })).toEqual({
    refused: AUTOMATION_TOOL_REFUSAL,
  });

  expect(await home.owner.ownerAutomations("abcdefgh12345678", { action: "list" })).toEqual({
    refused: AUTOMATION_TOOL_REFUSAL,
  });
}, 60_000);

it("fails the automations tool when owner cannot confirm the session's claim", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  home.script(
    scripted([
      { say: "Ready" },
      { call: { name: "automations", arguments: () => ({ action: "list" }) } },
      { say: "Refused" },
    ]),
  );

  await home.startWeb("Say ready", { answer: "Ready" });

  await runInDurableObject(home.owner, (_, state) =>
    // SAFETY: `startWeb` set `publicId` from the id `createWebSession` minted, a `PublicSessionId`.
    state.storage.delete(sessionOriginKey(home.publicId as PublicSessionId)),
  );

  await home.prompt("List the automations", { answer: "Refused" });

  expect(await toolFacts(home)).toEqual([
    {
      tool: "automations",
      isError: true,
      text: expect.stringContaining(AUTOMATION_TOOL_REFUSAL),
    },
  ]);
}, 60_000);

forEachHome(
  "the automations tool lists and saves in owner's store",
  async (home) => {
    home.script(
      scripted([
        { call: { name: "automations", arguments: () => ({ action: "list" }) } },
        {
          call: {
            name: "automations",
            arguments: () => ({
              action: "create",
              name: "Nightly",
              prompt: "Check the open pull requests for stale ones",
              schedule: "0 9 * * 1-5",
              timeZone: "UTC",
              webhook: true,
            }),
          },
        },
        {
          call: {
            name: "automations",
            arguments: () => ({ action: "read", id: automationId(home, 0) }),
          },
        },
        {
          call: {
            name: "automations",
            arguments: () => ({
              action: "update",
              id: automationId(home, 0),
              name: "Nightly v2",
            }),
          },
        },
        {
          call: {
            name: "automations",
            arguments: () => ({ action: "delete", id: automationId(home, 0) }),
          },
        },
        { call: { name: "automations", arguments: () => ({ action: "list" }) } },
        {
          call: {
            name: "automations",
            arguments: () => ({
              action: "create",
              name: "Reviewer",
              prompt: "Review the pull request",
            }),
          },
        },
        {
          call: {
            name: "automations",
            arguments: () => ({ action: "run", id: automationId(home, 1) }),
          },
        },
        { say: "Done" },
      ]),
    );

    await home.startWeb("Set up and run an automation", { answer: "Done" });

    const results = await home.toolResults();

    const run: unknown = JSON.parse(results.at(-1)?.text ?? "{}");

    return {
      results: results.slice(0, -1).map(({ tool, isError, text }) => ({ tool, isError, text })),
      run: {
        started:
          Schema.is(Schema.Struct({ sessionId: Schema.String, duplicate: Schema.Boolean }))(run) &&
          run.duplicate === false,
      },

      ownerAutomations: await ownerAutomationNames(home),
      webhookSecrets: results.filter(({ text }) => text.includes("secret=")).length,
    };
  },
  {
    baseline: (observation) => {
                                                                                                   
      const results = observedToolFacts(observation);

      expect(results).toHaveLength(7);
      expect(results[0]).toEqual({
        tool: "automations",
        isError: false,
        text: expect.stringContaining('"automations":[]'),
      });
      expect(results[1]).toEqual({
        tool: "automations",
        isError: false,
        text: expect.stringContaining('"name":"Nightly"'),
      });
      expect(results[1]?.text).toContain('"webhook":true');
      expect(results[2]?.text).toContain('"schedule":"0 9 * * 1-5"');
      expect(results[3]?.text).toContain('"name":"Nightly v2"');
      expect(results[4]).toEqual({
        tool: "automations",
        isError: false,
        text: '{"deleted":true}',
      });
      expect(results[5]?.text).toContain('"automations":[]');
      expect(results[6]?.text).toContain('"name":"Reviewer"');
      expect(observation.run).toEqual({ started: true });
      expect(observation.ownerAutomations).toEqual(["Reviewer"]);
      expect(observation.webhookSecrets).toBe(0);
    },
  },
);

it("keeps a session object's own automations store empty", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  home.script(
    scripted([
      {
        call: {
          name: "automations",
          arguments: () => ({
            action: "create",
            name: "Nightly",
            prompt: "Check the open pull requests for stale ones",
            schedule: "0 9 * * 1-5",
          }),
        },
      },
      { say: "Saved" },
    ]),
  );

  await home.startWeb("Add a nightly automation", { answer: "Saved" });

  const own = await runInDurableObject(home.stub, (agent) =>
    agent["harness"].snapshot(AutomationIndex, BACKGROUND_CONTEXT),
  );

  expect(own).toBeUndefined();
  expect(await ownerAutomationNames(home)).toEqual(["Nightly"]);
}, 60_000);

it("takes no owner RPC from a session hosted in owner, and one claim read per call from a session object", async () => {

  await prepare("owner");

  const hosted = new Home("owner");

  const forwarded = vi.spyOn(Agent.prototype, "ownerAutomations");

  hosted.script(
    scripted([
      { call: { name: "automations", arguments: () => ({ action: "list" }) } },
      { say: "Listed" },
    ]),
  );

  await hosted.startWeb("List the automations", { answer: "Listed" });

  expect(await toolFacts(hosted)).toEqual([
    {
      tool: "automations",
      isError: false,
      text: expect.stringContaining('"automations":[]'),
    },
  ]);
  expect(forwarded).not.toHaveBeenCalled();

  vi.restoreAllMocks();
  await prepare("session-object");

  const adopted = new Home("session-object");

  const rpc = vi.spyOn(Agent.prototype, "ownerAutomations");

  adopted.script(
    scripted([
      { say: "Ready" },
      { call: { name: "automations", arguments: () => ({ action: "list" }) } },
      { say: "Listed" },
    ]),
  );

  await adopted.startWeb("Say ready", { answer: "Ready" });

  const claim = [
    homeKey(adopted.publicId),
    remoteParentKey(adopted.publicId),
    // SAFETY: `startWeb` set `publicId` from the id `createWebSession` minted, a `PublicSessionId`.
    sessionOriginKey(adopted.publicId as PublicSessionId),
  ];

  const reads = await runInDurableObject(adopted.owner, (_, state) =>
    vi.spyOn(state.storage, "get"),
  );

  reads.mockClear();

  await adopted.prompt("List the automations", { answer: "Listed" });

  expect(await toolFacts(adopted)).toEqual([
    {
      tool: "automations",
      isError: false,
      text: expect.stringContaining('"automations":[]'),
    },
  ]);
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(batchedReads(reads, claim)).toBe(1);
}, 120_000);

function batchedReads(
  spy: { mock: { calls: readonly unknown[][] } },
  keys: readonly string[],
): number {
  return spy.mock.calls.filter((call) => {
    const [read] = call;

    return (
      Array.isArray(read) && read.length === keys.length && keys.every((key) => read.includes(key))
    );
  }).length;
}

function observedToolFacts(
  observation: Observation,
): { tool: string; isError: boolean; text: string }[] {
  const results = observation.results;

  if (!Array.isArray(results)) return [];

  return results.flatMap((result) =>
    Schema.is(Schema.Struct({ tool: Schema.String, isError: Schema.Boolean, text: Schema.String }))(
      result,
    )
      ? [result]
      : [],
  );
}

function automationIds(home: Home): string[] {
  const ids: string[] = [];

  for (const request of home.modelRequests)
    for (const output of request.outputs) {
      const parsed: unknown = JSON.parse(output);

      if (Schema.is(Schema.Struct({ id: Schema.String }))(parsed) && !ids.includes(parsed.id))
        ids.push(parsed.id);
    }

  return ids;
}

function automationId(home: Home, index: number): string {
  const id = automationIds(home)[index];

  if (id === undefined) throw new Error(`the tool has created no automation at index ${index}`);

  return id;
}

async function ownerAutomationNames(home: Home): Promise<string[]> {
  const response = await home.route("GET", "/api/automations");

  if (response.status !== 200) throw new Error(`GET /api/automations answered ${response.status}`);

  const parsed = Schema.decodeUnknownSync(
    Schema.Struct({ automations: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  )(await response.json());

  return parsed.automations.map((automation) => automation.name);
}

forEachHome(
  "a worker spawned from a web-started session",
  async (home) => {
    home.script(
      scripted([
        {
          call: {
            name: "spawn_task",
            arguments: () => ({ prompt: "Report what you find", mode: "ask" }),
          },
        },
        { say: "Spawned" },
      ]),
    );

    await home.startWeb("Spawn a worker", { answer: "Spawned" });

    return {

      results: (await toolFacts(home)).map(({ tool, isError, text }) => ({
        tool,
        isError,
        spawned: text?.startsWith("Spawned task `") === true,
      })),
      children: await childrenOf(home),
    };
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([{ tool: "spawn_task", isError: false, spawned: true }]);
      expect(observation.children).toBe(1);
    },
  },
);

forEachHome(
  "a web-started session is messaged by another one",
  async (home) => {
    let target = "";

    home.script(
      scripted([
        { say: "Hello from the first" },
        { say: "Hello from the second" },
        {
          call: {
            name: "send_to_session",
            arguments: () => ({ id: target, message: "Parity message to the first session" }),
          },
        },
        { say: "Sent" },
      ]),
    );

    await home.startWeb("Say hello first", { answer: "Hello from the first" });

    target = home.publicId;

    await home.startWeb("Say hello second", { answer: "Hello from the second" });
    await home.prompt("Message the first session", { answer: "Sent" });

    return {
      results: (await home.toolResults())
        .filter(({ tool }) => tool === "send_to_session")

        .map(({ tool, isError, text }) => ({
          tool,
          isError,
          text: text.split(target).join("<target>"),
        })),
      received: await received(home, target),
    };
  },
  {

    baseline: (observation) => {
      expect(observation.results).toEqual([
        {
          tool: "send_to_session",
          isError: false,
          text: "Delivery `tool:<task>` status=started: It was idle, so the message started a new turn.",
        },
      ]);
      expect(observation.received).toBe(true);
    },
  },
);

async function childrenOf(home: Home) {
  const response = await home.route("GET", `/api/sessions/${home.publicId}/children`);

  if (response.status !== 200) return -1;

  const parsed = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({ children: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    ),
  )(await response.text());

  return Option.isNone(parsed) ? -1 : parsed.value.children.length;
}

async function received(home: Home, target: string): Promise<boolean> {
  const response = await home.route("GET", `/api/sessions/${target}`);

  if (response.status !== 200) return false;

  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Snapshot))(await response.text());

  if (Option.isNone(parsed)) return false;

  return parsed.value.entries
    .flatMap((entry) => entry.model ?? [])
    .some((message) => messageText(message).includes("Parity message to the first session"));
}

async function toolFacts(home: Home) {
  return (await home.toolResults()).map(({ tool, isError, text }) => ({
    tool,
    isError,
    ...(text.length > 0 && { text }),
  }));
}

async function parentMessages(home: Home) {
  const text = await home.owner.transcript(home.parent);

  if (text === undefined) throw new Error("owner serves no transcript for the parent");

  const messages = Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));

  return messages.entries
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "user")
    .map((message) => parseSessionMessage(messageText(message)))
    .flatMap((message) => (message === undefined ? [] : [message]))
    .map((message) => ({
      kind: message.kind,
      failed: message.kind === "report" && message.failed,
                                                                                                   
      fromSelf: message.session === home.publicId,
      ...(message.kind === "report" && { text: message.text, evidence: message.evidence }),
    }));
}

forEachHome(
  "an orchestrator is briefed, listed and flagged the same in either home",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    await home.startWeb("Own the public API in api/", { answer: "Ready", orchestrator: true });

    const row = await home.row((settled) => settled.orchestrator === true);

    let listedOrchestrator: boolean | null = null;
    let listedArea: string | null = null;

    await expect
      .poll(
        async () => {
          const listed = (await home.owner.sessions()).find(
            (candidate) => candidate.id === home.publicId,
          );

          listedOrchestrator = listed === undefined ? null : listed.orchestrator === true;
          listedArea = listed?.area ?? null;

          return listedArea;
        },
        { timeout: 20_000, interval: 100 },
      )
      .toBe("Own the public API in api/");

    return {
      briefed: home.prompted("You are an orchestrator"),
      coordinating: home.prompted("Coordinate, don't investigate."),
                                                                               
      workerBriefing: home.prompted("You are a worker"),
      orchestrator: row.orchestrator === true,
      area: row.area ?? null,
      listedOrchestrator,
      listedArea,
    };
  },
  {

    baseline: (observation) => {
      expect(observation).toMatchObject({
        briefed: true,
        coordinating: true,
        workerBriefing: false,
        orchestrator: true,
        area: "Own the public API in api/",
        listedOrchestrator: true,
        listedArea: "Own the public API in api/",
      });
    },
  },
);

forEachHome(
  "another session can hand work to an orchestrator",
  async (home) => {

    const sender = await home.owner.createSession({});

    if (!("id" in sender)) throw new Error(`owner refused the sender: ${sender.error}`);

    let lead = "";

    home.script(
      scripted([
        { say: "Ready" },
        {
          call: {
            name: "send_to_session",
            arguments: () => ({ id: lead, message: "Please take the API work" }),
          },
        },
        { say: "Sent" },
      ]),
    );

    await home.startWeb("Own the public API in api/", { answer: "Ready", orchestrator: true });

    lead = home.publicId;

    await home.owner.prompt(sender.id, "Hand the API work over", crypto.randomUUID());

    let result = "not sent yet";

    await expect
      .poll(
        async () => {
          const response = await home.route("GET", `/api/sessions/${sender.id}`);

          if (response.status !== 200) return "no transcript";

          const snapshot = Schema.decodeUnknownSync(Snapshot)(await response.json());

          result =
            snapshot.entries
              .flatMap((entry) => entry.model ?? [])
              .filter(
                (message) =>
                  message.role === "toolResult" && message.toolName === "send_to_session",
              )
              .map(messageText)
              .at(-1) ?? "not sent yet";

          return result;
        },
        { timeout: 30_000, interval: 100 },
      )
      .not.toBe("not sent yet");

    if (home.home === "session-object") expect(result).toContain("handed to the object hosting it");
    else expect(result).toContain("It was idle, so the message started a new turn.");

    return {
      delivered: /^Delivery `tool:[^`]+` status=(?:started|sent):/.test(result),
      refused: result.startsWith("No task/session with id"),
    };
  },
  {
                                                                                 
    baseline: (observation) => {
      expect(observation).toEqual({ delivered: true, refused: false });
    },
  },
);
