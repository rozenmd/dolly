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

/**
 * Parity for the tools a session calls: the same tool call, in a worker hosted in `owner` and in a
 * worker hosted in its own session object, compared by what the model saw and what `owner` stored.
 *
 * These are the tools the audit found broken or landing in the wrong object in a session object:
 * papercuts (its own SQLite instead of `owner`'s), OAuth credentials (a refresh has no home there),
 * `retitle_session` (the sidebar row `owner` serves), the file tools (whose sandbox must be the
 * session's own, never the object's colliding local id) and `send_to_session` (the parent's
 * transcript is written by `owner`, so a report from an adopted worker has to reach it too).
 *
 * GitHub and MCP live in test/parity-services.test.ts: each is one more outbound protocol to fake.
 *
 * The automations tool is the one that may act only in a session the owner started from the web app
 * (`startWeb`), not in a worker: its parity runs compare a web session hosted in `owner` with one
 * hosted in its own object, which is what `startWeb` creates.
 */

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
    // No gap: since #306 the papercut store is `owner`'s whichever object logs the entry. The
    // baseline pins both halves: the tool answered, and the entry is in `owner`'s store.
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
    // The credential the owner stored has expired: the fake provider answers only a request that
    // carries a refreshed token, which is the point of the scenario.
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

      // Inference only answers the token the refresh just issued: a run that stored the rotated
      // credential but still sent the expired one is refused like any bad credential, so the
      // successful answer below proves the request carried what was refreshed.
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
              // The fake refresh answers these two: the token `owner` stores was rotated or not.
              rotated:
                credential.access === "rotated-access" && credential.refresh === "rotated-refresh",
              usable: credential.expires > Date.now(),
            },
    };
  },
  {
    // No gap: since #306 a session object refreshes the owner's credential through owner, and the
    // run answers on the rotated token. The baseline pins all three facts.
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
      // Only whether the call worked: the `previous` title its result carries is the automatic
      // title, which is a different feature (and one that differs between the homes today).
      results: (await home.toolResults()).map(({ tool, isError }) => ({ tool, isError })),
      title: row.title,
    };
  },
  {
    // No gap: an adopted session's title change does reach `owner`'s row, through the facts its
    // object pushes (session-facts.ts). This scenario is the proof that it keeps doing so.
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

    // The first turn runs nothing that touches a sandbox: the session's name (and so its sandbox's)
    // only exists once the spawn has minted it.
    await home.start("Say ready", { answer: "Ready" });

    // The session's own sandbox, and the one its local conversation id names in its own object:
    // that integer is the parent's here, which is the collision the programme has to avoid.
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
    // No gap: every sandbox name in agent.ts comes through `workspaceNameOf`, so an adopted session
    // writes into the sandbox named by its public id, never the integer its own object happens to
    // share with the parent. The scenario fails if that stops holding.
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
            // The briefing names the parent by the id `owner` records for it, which the scenario can
            // only read once the spawn has created the parent.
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
      // Only whether the call worked: the receipt's wording (`status=started` from a local child's
      // delivery, `status=delivered` through `owner.childReport`) is the tool's own bookkeeping and
      // differs between the homes today, though both deliver the same message.
      results: (await home.toolResults()).map(({ tool, isError }) => ({ tool, isError })),
      messages: await parentMessages(home),
    };
  },
  {
    // No gap: both homes write the parent's transcript in `owner`, a local child directly and an
    // adopted one through `owner.childReport`. The scenario fails if a report stops arriving.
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

/**
 * A spawned worker cannot manage the owner's automations, in either home: the rule is the same one
 * the tool has always had (a session the owner started from the web app), and this is the
 * case where a session object's own records would otherwise answer it wrongly — its local
 * conversation has no parent to find and no GitHub or Slack thread, so the origin walk there would
 * call every worker a web session.
 */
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

    // The composer's own start, then the owner's first message: no spawn, no briefing, no parent.
    await home.startWeb("Name this session", { answer: "Renamed" });

    const row = await home.row((settled) => settled.title === "Parity web title");

    return {
      // The reply's own text, so a home that answers something else cannot pass on the flags alone.
      results: await toolFacts(home),
      title: row.title,
    };
  },
  {
    // No gap: a web-started session in an object of its own is the same adopted session a spawned
    // worker is, so `retitle_session` moves the row `owner` serves for it either way.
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

/**
 * The claim `owner` checks on the forwarded call: a public id it cannot confirm as one of its own
 * web session objects is tagged as refused, and the forwarding seam raises it as the tool's own
 * error rather than a successful `{error}` answer.
 */
it("refuses an automations claim owner cannot confirm", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  home.script(scripted([{ say: "Ready" }]));

  await home.start("Say ready", { answer: "Ready" });

  // A spawned worker in its own object: `owner` has a home and a parent record for it, and no web
  // origin.
  expect(await home.owner.ownerAutomations(home.publicId, { action: "list" })).toEqual({
    refused: AUTOMATION_TOOL_REFUSAL,
  });

  // A real session `owner` minted itself, but hosted in `owner`: it has no home record at all.
  expect(await home.owner.ownerAutomations(home.parent, { action: "list" })).toEqual({
    refused: AUTOMATION_TOOL_REFUSAL,
  });

  // An id of the right shape it never minted.
  expect(await home.owner.ownerAutomations("abcdefgh12345678", { action: "list" })).toEqual({
    refused: AUTOMATION_TOOL_REFUSAL,
  });
}, 60_000);

/**
 * A claim `owner` cannot confirm fails the tool exactly as the tool's own refusal does: the
 * forwarding seam raises owner's `refused` tag as the tool's own error, so the call is a failed
 * tool result rather than a successful `{error}` answer.
 */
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

  // The object still holds the web session it adopted; `owner`'s own record of that creation is
  // gone, so the id the tool forwards can no longer be confirmed.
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

/**
 * Every action of the automations tool, from a web session in each home, against the one store
 * `owner` fires from. A session object's own store is never read or written: the call runs in
 * `owner`, and its own harness holds no automation document (checked below, in the one-home test).
 */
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
    // The run starts a session in `owner`, whose id is a per-home conversation id: compare that it
    // named one and that the run was not a duplicate, not which one.
    const run: unknown = JSON.parse(results.at(-1)?.text ?? "{}");

    return {
      results: results.slice(0, -1).map(({ tool, isError, text }) => ({ tool, isError, text })),
      run: {
        started:
          Schema.is(Schema.Struct({ sessionId: Schema.String, duplicate: Schema.Boolean }))(run) &&
          run.duplicate === false,
      },
      // The same view Settings > Automations reads, from `owner`: the automation that survived is
      // there, and the webhook URL it carries (with its secret) was never in a tool result.
      ownerAutomations: await ownerAutomationNames(home),
      webhookSecrets: results.filter(({ text }) => text.includes("secret=")).length,
    };
  },
  {
    baseline: (observation) => {
      // The tool's outputs are JSON values in the observation; the run's is compared by its facts.
      const results = observedToolFacts(observation);

      // Eight results: list, create, read, update, delete, list, create, run. The run is compared
      // by its facts above; the other seven are the tool's own output, unchanged from `owner`.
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

/**
 * The session object's own store stays empty: `owner` holds the only automations, and the tool's
 * call never writes the index or a definition beside the conversation that asked.
 */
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

/**
 * `owner`-hosted sessions are unchanged: the tool calls the store's own method, exactly as it did
 * before the borrow existed, and makes no RPC. A session object makes exactly one per tool call,
 * and `owner` reads the claim in one batched three-key `get` inside it.
 */
it("takes no owner RPC from a session hosted in owner, and one claim read per call from a session object", async () => {
  // The owner home: one tool call, and the method a session object's RPC would reach is never
  // entered — the store is called directly.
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

  // The session-object home: the same one call, forwarded once — the RPC is the only added work.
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

  // Create and settle the session first, so the measured call is the tool's alone.
  await adopted.startWeb("Say ready", { answer: "Ready" });

  // The keys the claim check reads, as `owner` stores them: the home it minted, the parent record
  // a spawn would have written (absent here), and the web origin it wrote.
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

/** How many of a storage `get` spy's calls read exactly `keys` in one batch. */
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

/** The tool results a scenario reported, as the fact the baselines assert on. */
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

/** The ids of the automations the tool created, in the order the provider first saw them. */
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

/** One created automation's id, as the scripted tool call has to name it. */
function automationId(home: Home, index: number): string {
  const id = automationIds(home)[index];

  if (id === undefined) throw new Error(`the tool has created no automation at index ${index}`);

  return id;
}

/** The names Settings > Automations lists in `owner`, through the route the web app reads. */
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
      // The reply names the child's own id, its url and its creation instant, which are per home (a
      // conversation id and an empty url there, a public id and a link here): the observation pins
      // what the tool said happened, not the number it names.
      results: (await toolFacts(home)).map(({ tool, isError, text }) => ({
        tool,
        isError,
        spawned: text?.startsWith("Spawned task `") === true,
      })),
      children: await childrenOf(home),
    };
  },
  {
    // A web-app session is a session at the root of the tree in either home: its `spawn_task`
    // creates a child exactly as any other session's does, and the child's object is recorded under
    // it. (A web root records no spawn depth, and the boundary accepts the `0` a session at the top
    // of its own tree sends — agent.ts `createChildForSessionObject`.)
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

    // Two sessions started the way the composer starts them: the second messages the first.
    await home.startWeb("Say hello first", { answer: "Hello from the first" });

    target = home.publicId;

    await home.startWeb("Say hello second", { answer: "Hello from the second" });
    await home.prompt("Message the first session", { answer: "Sent" });

    return {
      results: (await home.toolResults())
        .filter(({ tool }) => tool === "send_to_session")
        // The target is the session's own id, which is per home: the observation names what the
        // reply said, not that id.
        .map(({ tool, isError, text }) => ({
          tool,
          isError,
          text: text.split(target).join("<target>"),
        })),
      received: await received(home, target),
    };
  },
  {
    // No gap in the owner home: both sessions are conversations there, so the message arrives.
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
    // Recorded gap: a web session in an object of its own cannot name another one. The rung that
    // lets a web-app session message a session `owner` created itself in another object lives in
    // `Coordination.send` (`homedTarget`), and only `owner` answers it: the sender here is in a
    // session object, where its adopted conversation reads as web-started, so `send` still refuses a
    // name it cannot place. Messages FROM a session in its own object are a later step; this records
    // the answer this branch gives, nothing else.
    expectedGap: () => ({
      reason: "a web session in its own object cannot reach another one with send_to_session",
      expect: {
        results: [
          {
            tool: "send_to_session",
            isError: false,
            text: "No task/session with id `<target>`.",
          },
        ],
        received: false,
      },
    }),
  },
);

/** The children `owner` lists for the scenario's session. */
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

/** Whether `target`'s transcript holds the message this scenario delivered to it. */
async function received(home: Home, target: string): Promise<boolean> {
  const response = await home.route("GET", `/api/sessions/${target}`);

  if (response.status !== 200) return false;

  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Snapshot))(await response.text());

  if (Option.isNone(parsed)) return false;

  return parsed.value.entries
    .flatMap((entry) => entry.model ?? [])
    .some((message) => messageText(message).includes("Parity message to the first session"));
}

/** The tool results the model was handed, reduced to the facts a comparison is about. */
async function toolFacts(home: Home) {
  return (await home.toolResults()).map(({ tool, isError, text }) => ({
    tool,
    isError,
    ...(text.length > 0 && { text }),
  }));
}

/**
 * The messages `owner` delivered into the parent's transcript, parsed as the web app reads them.
 *
 * Both homes report through `owner`: a local child writes its parent's conversation there, and an
 * adopted one calls `owner.childReport`, so the observation is the same conversation.
 */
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
      // The reporter is named in the label; comparing the name itself would compare a per-home id.
      fromSelf: message.session === home.publicId,
      ...(message.kind === "report" && { text: message.text, evidence: message.evidence }),
    }));
}

/**
 * An orchestrator is a session with a standing briefing, a flag and an area — and, since it can
 * live in an object of its own, nothing about that may depend on which object hosts it. The prompt
 * is read from the model request itself (no route serves it), the row from the route the sidebar
 * reads, and the flag from what `owner` stored, so a home that briefs its session and one that only
 * looks like it are not the same observation.
 */
forEachHome(
  "an orchestrator is briefed, listed and flagged the same in either home",
  async (home) => {
    home.script(scripted([{ say: "Ready" }]));

    // The composer's orchestrator start: its own switch moves it, and the first line of the
    // owner's first message becomes its area.
    await home.startWeb("Own the public API in api/", { answer: "Ready", orchestrator: true });

    const row = await home.row((settled) => settled.orchestrator === true);

    // The row `owner`'s own list serves: the session's own object's answer is above, and this is
    // the copy the sidebar, `list_sessions` and the chief read — built from what `owner` stored.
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
      // A worker's briefing is not an orchestrator's, and the other way round.
      workerBriefing: home.prompted("You are a worker"),
      orchestrator: row.orchestrator === true,
      area: row.area ?? null,
      listedOrchestrator,
      listedArea,
    };
  },
  {
    // No gap: both homes brief, list and store the same orchestrator. The baseline keeps the
    // comparison honest — two homes that both failed would otherwise agree.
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

/**
 * Another session handing work to an orchestrator in its own object. `send_to_session` reaches it in
 * both homes: a homed target goes through the `send` rung (`coordination.ts`) to the object that
 * hosts it. The two receipts differ by design — `owner` starts the turn itself, an object hands the
 * message over and says so — so each run asserts its own wording and the observation parity
 * compares is the delivery itself, which is the behaviour the feature promises.
 */
forEachHome(
  "another session can hand work to an orchestrator",
  async (home) => {
    // The sender: a session `owner` hosts, started before the orchestrator's switch is turned on,
    // so it is a top-level session that may reach every other one, as the chief of staff does.
    const sender = await home.owner.createSession({});

    if (!("id" in sender)) throw new Error(`owner refused the sender: ${sender.error}`);

    // The tool call names the orchestrator, which this scenario learns only after its own start.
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

    // The sender's own tool result: the one thing the feature is about.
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

    // The receipt is each home's own, and asserted where it is decided: `owner` starts the turn,
    // an object hands the message to the object hosting the target.
    if (home.home === "session-object") expect(result).toContain("handed to the object hosting it");
    else expect(result).toContain("It was idle, so the message started a new turn.");

    return {
      delivered: /^Delivery `tool:[^`]+` status=(?:started|sent):/.test(result),
      refused: result.startsWith("No task/session with id"),
    };
  },
  {
    // Both homes deliver, so this cannot pass by two homes failing the same way.
    baseline: (observation) => {
      expect(observation).toEqual({ delivered: true, refused: false });
    },
  },
);
