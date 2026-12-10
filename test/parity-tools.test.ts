import { expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { parseSessionMessage } from "../src/child-report-message";
import { Snapshot } from "../src/transcript";
import { expiredCredential, forEachHome, Home, messageText, scripted } from "./parity";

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
      results: (await home.toolResults()).map(({ tool, isError }) => ({ tool, isError })),
      title: row.title,
    };
  },
  {
    // No gap: a web-started session in an object of its own is the same adopted session a spawned
    // worker is, so `retitle_session` moves the row `owner` serves for it either way.
    baseline: (observation) => {
      expect(observation.results).toEqual([{ tool: "retitle_session", isError: false }]);
      expect(observation.title).toBe("Parity web title");
    },
  },
);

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
