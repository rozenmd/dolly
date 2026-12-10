import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { reportTotals, type RowsReport } from "../src/rows-meter";
import { SavedSession } from "../src/session-contracts";
import { HistoryPage, PromptIndex, Snapshot } from "../src/transcript";
import { forEachHome, Home, messageText, ownerStub, prepare, scripted, whoIs } from "./parity";

/**
 * Parity for the per-session routes the web app calls: the same request against a worker hosted in
 * `owner` and one hosted in its own session object, compared by status and by what the body says.
 *
 * `GET /:id`, `/history`, `/prompts`, `POST /messages` and `POST /abort` are routed to the object
 * that hosts the session (session-home.ts `agentFor`/`routedRead`): they must answer the same from
 * either home, and the abort must really cancel the run, not just acknowledge it. The sidebar's own
 * choices — a rename, archive and the session's model settings — used to be `owner`'s routes that
 * refused a session with a home; since #310 they are the session's own metadata, written by the
 * object that hosts it and pushed back as fresh facts, so they are compared directly too.
 */

forEachHome(
  "the per-session routes answer the same from either home",
  async (home) => {
    home.script(
      scripted([{ say: "Hello from the worker" }, { say: "Second answer from the worker" }]),
    );

    await home.start("Say hello", { answer: "Hello from the worker" });

    // A second turn, sent the way the web app sends one, so the transcript, history and prompt
    // index have two of each.
    const sent = await home.route("POST", `/api/sessions/${home.publicId}/messages`, {
      content: "Say it again",
      requestId: crypto.randomUUID(),
    });

    await home.settled("Second answer from the worker");

    // `through` is the newest entry id a page starts from: any id past the end reads everything,
    // which is what makes the same request meaningful in both homes.
    const through = "?through=999999";
    const transcript = await read(home, `/api/sessions/${home.publicId}`);
    const history = await read(home, `/api/sessions/${home.publicId}/history${through}`);
    const prompts = await read(home, `/api/sessions/${home.publicId}/prompts${through}`);

    return {
      sent: { status: sent.status, accepted: accepted(await sent.text()) },
      transcript: { status: transcript.status, answers: answers(transcript.body) },
      // The first prompt is the spawn's own briefing, which names per-home ids: the route's answer
      // is compared by how many prompts it holds and the newest one's text.
      history: summary(history.status, historyPrompts(history.body)),
      prompts: summary(prompts.status, promptIndex(prompts.body)),
    };
  },
  {
    // No gap: these routes are served by the object that hosts the session, whichever it is.
    baseline: (observation) => {
      expect(observation.sent).toEqual({ status: 202, accepted: true });
      expect(observation.transcript).toEqual({
        status: 200,
        answers: ["Hello from the worker", "Second answer from the worker"],
      });
      expect(observation.history).toEqual({ status: 200, count: 2, latest: "Say it again" });
      expect(observation.prompts).toEqual({ status: 200, count: 2, latest: "Say it again" });
    },
  },
);

forEachHome(
  "aborting a running worker cancels its model request",
  async (home) => {
    let started = false;
    let aborted = false;

    home.script(
      scripted([
        { say: "Hello from the worker" },
        // The second turn's request is held open until the route aborts it, so the abort has work
        // to stop: only the signal firing proves the run was cancelled, not acknowledged.
        {
          hold: {
            started: () => {
              started = true;
            },
            aborted: () => {
              aborted = true;
            },
          },
        },
      ]),
    );

    await home.start("Say hello", { answer: "Hello from the worker" });

    const sent = await home.route("POST", `/api/sessions/${home.publicId}/messages`, {
      content: "Think for a long time",
      requestId: crypto.randomUUID(),
    });

    await expect.poll(() => started, { timeout: 20_000, interval: 25 }).toBe(true);

    const stop = await read(home, `/api/sessions/${home.publicId}/abort`, "POST");

    await expect.poll(() => aborted, { timeout: 20_000, interval: 25 }).toBe(true);

    // The abort has to leave the run stopped, not just answer: wait for the row to say so.
    const row = await home.row((settled) => settled.running !== true);

    return {
      sent: { status: sent.status, accepted: accepted(await sent.text()) },
      stopped: { status: stop.status, ...json(stop.body) },
      cancelled: aborted,
      running: row.running === true,
      answers: await home.answers(),
    };
  },
  {
    // No gap: a hosted session's abort reaches the object that runs it, and cancels the run there.
    baseline: (observation) => {
      expect(observation.sent).toEqual({ status: 202, accepted: true });
      expect(observation.stopped).toEqual({ status: 200, state: "aborted" });
      expect(observation.cancelled).toBe(true);
      expect(observation.running).toBe(false);
    },
  },
);

forEachHome(
  "the sidebar's own choices reach the session in either home",
  async (home) => {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    // The three choices the sidebar writes: a title, an archive and the session's model settings.
    // Each is the session's own metadata, so the object that hosts it applies it and pushes the
    // row the web app then shows.
    const renamed = await read(home, `/api/sessions/${home.publicId}/title`, "PUT", {
      title: "Parity rename",
    });

    const archived = await read(home, `/api/sessions/${home.publicId}`, "PUT", { archived: true });

    const settings = await read(home, `/api/sessions/${home.publicId}/settings`, "PUT", {
      thinkingLevel: "high",
    });

    // Wait for both facts the observation reads: the title and the archive are two pushes, and the
    // row stops being polled as soon as the predicate holds.
    const row = await home.row(
      (settled) => settled.title === "Parity rename" && settled.archived === true,
    );

    // Only the answer and the choice each route sets: the rest of a body (`previous`, timestamps,
    // the model a home would fall back to) is per-home and says nothing about the route.
    return {
      renamed: { status: renamed.status, title: json(renamed.body)["title"] ?? null },
      archived: { status: archived.status, archived: row.archived === true },
      settings: {
        status: settings.status,
        thinkingLevel: json(settings.body)["thinkingLevel"] ?? null,
      },
    };
  },
  {
    // No gap: since #310 these are the session's own metadata, routed to the object that hosts it
    // (`updateSession`/`renameSession`/`configureSession` in api.ts), so both homes answer the same.
    baseline: (observation) => {
      expect(observation.renamed).toEqual({ status: 200, title: "Parity rename" });
      expect(observation.archived).toEqual({ status: 200, archived: true });
      expect(observation.settings).toEqual({ status: 200, thinkingLevel: "high" });
    },
  },
);

/**
 * The row route for a session that lives in its own object: the one place this change could have
 * made the route answer something `owner` never did.
 *
 * `owner.remoteSessionRow` is what `GET /api/sessions/:id/row` answered for a homed session until the
 * route moved, so it is the answer to match, field for field, from the same session at the same
 * moment. Both are the same `remoteRowAtOrigin` over the same conversation; what could differ is the
 * three fields only `owner` decides (the parent it recorded, whether that parent is the chief, the
 * workspace a row under any other parent joins), which is what the comparison is for.
 */
it("serves a homed session's row from its own object, field for field what owner answers", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    // `owner`'s answer is built from the facts the object pushes on its own timer (250 ms after a
    // change), so wait for the push before comparing the two answers.
    await expect
      .poll(() => ownerStub().remoteFact(home.publicId), { timeout: 30_000, interval: 100 })
      .toBeDefined();

    const bodies: string[] = [];

    for (let read = 0; read < 3; read++) {
      const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

      expect(response.status).toBe(200);
      bodies.push(await response.text());
    }

    // One row, whoever asked and however often: the object answers from its own state.
    expect(new Set(bodies).size).toBe(1);

    // The cost, in the counters `owner` keeps for exactly this (rows-meter.ts): `owner` answered no
    // row for any of the three reads, and it was asked for the object's row origin once.
    await runInDurableObject(ownerStub(), (agent) => agent["rows"].flush());

    const report = await home.route("GET", "/api/debug/rows?hours=1");

    expect(report.status).toBe(200);

    // SAFETY: the body is the debug route's own `RowsReport` (rows-meter.ts).
    const calls = reportTotals((await report.json()) as RowsReport).calls;

    expect(calls["remoteSessionRow"]).toBeUndefined();
    expect(calls["ownerServices.rowOrigin"]).toBe(1);

    // What `owner` answers for the same session, serialised the way the route serialises its own.
    const ownerRow = await ownerStub().remoteSessionRow(home.publicId);

    expect(ownerRow).toBeDefined();
    expect(JSON.parse(bodies[0] ?? "null")).toEqual(JSON.parse(JSON.stringify(ownerRow)));
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

/**
 * A chief of staff's child: the one row where `owner` decides something from a record the object
 * cannot see — its parent is the chief, so its row is a delegation rather than an automatic review
 * and it keeps a workspace of its own instead of joining the chief's (`RowOrigin`'s `chiefChild`).
 *
 * The parent is recorded as the chief after the spawn and before the route is first read, because
 * the object asks `owner` for its row origin once per instance, on the first row request. A worker
 * the chief really spawned is spawned differently (a workspace of its own from the start); what this
 * proves is that the flag reaches both paths and that they answer one row, and the rule it turns on
 * is tested with both answers in `test/session-facts.test.ts` (`remoteRowAtOrigin`).
 */
it("answers a chief's child row as owner does", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Investigated it" }]));

    await home.start("Investigate it", { answer: "Investigated it" });

    await runInDurableObject(ownerStub(), (_, state) =>
      state.storage.put("chief:session", home.parent),
    );

    await expect
      .poll(() => ownerStub().remoteFact(home.publicId), { timeout: 30_000, interval: 100 })
      .toBeDefined();

    const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

    expect(response.status).toBe(200);

    const row = await response.json<{ parentId?: string; workspaceId?: string }>();
    const ownerRow = await ownerStub().remoteSessionRow(home.publicId);

    // `owner`'s record of the chief is the only place the flag comes from, and both answers have it.
    expect(row.parentId).toBe(home.parent);
    expect(JSON.parse(JSON.stringify(row))).toEqual(JSON.parse(JSON.stringify(ownerRow)));
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

/**
 * The fields of the row this change moved, compared across the two homes: the row's own identity,
 * the parent it hangs from, the workspace that follows from that parent, and the two markers
 * `remoteRowAtOrigin` decides. The rest of the row (its title, the model settings a spawn seeds) is
 * a per-home difference the scripted title and the seeded settings already produce on `main`, and
 * `GET /api/sessions/:id/row` answers it from the session's own state in both homes; the test above
 * compares that whole answer against `owner`'s for the same session.
 */
forEachHome(
  "the row route reports the same parent, workspace and markers in either home",
  async (home) => {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

    expect(response.status).toBe(200);

    const row = Schema.decodeUnknownSync(Schema.fromJsonString(SavedSession))(
      await response.text(),
    );

    // An id is named by the session it points at (`whoIs`), because `owner` names a spawned worker by
    // its conversation id and a session object by the public id it was minted as. A workspace is a
    // UUID the harness replaces with `<id>`, so it is reported as it is, and compared again by the
    // one fact this test is about: that the row joined the parent's workspace rather than its own.
    const named = (value: string | undefined) => (value === undefined ? null : whoIs(home, value));

    const parentWorkspace = await runInDurableObject(ownerStub(), async (_, state) => {
      const metadata = await state.storage.get<{ workspaceId?: string }>(
        `session-meta:${home.parentConversation()}`,
      );

      return metadata?.workspaceId;
    });

    return {
      id: named(row.id),
      parentId: named(row.parentId),
      workspaceId: row.workspaceId ?? null,
      joinsParentWorkspace: row.workspaceId !== undefined && row.workspaceId === parentWorkspace,
      automation: row.automation ?? null,
      archived: row.archived ?? null,
      kept: row.kept ?? null,
      running: row.running ?? null,
    };
  },
  {
    // No gap: the parent `owner` recorded, the workspace that follows from it and the markers it
    // decides are the same whichever object answers.
    baseline: (observation) => {
      expect(observation).toEqual({
        id: "the session",
        parentId: "the parent",
        // The parent's own recorded workspace, which both homes resolve to the same UUID shape.
        workspaceId: "<id>",
        joinsParentWorkspace: true,
        automation: null,
        archived: false,
        kept: null,
        running: false,
      });
    },
  },
);

/** One route call, with its body read as text so the comparison can pick fields out of it. */
async function read(
  home: Home,
  path: string,
  method = "GET",
  body?: Schema.Json,
): Promise<{ status: number; body: string }> {
  const response = await home.route(method, path, body);

  return { status: response.status, body: await response.text() };
}

/** The answer the messages route gives an accepted turn. */
const Submission = Schema.Struct({ submissionId: Schema.optional(Schema.Number) });

/** Whether the messages route accepted the turn: the submission it answers with. */
function accepted(body: string) {
  return Schema.decodeUnknownOption(Schema.fromJsonString(Submission))(body).pipe(
    Option.exists((parsed) => parsed.submissionId !== undefined),
  );
}

/** The assistant answers a transcript body holds, in order. */
function answers(body: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(body)
    .entries.flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "assistant")
    .map(messageText)
    .filter((text) => text.length > 0);
}

/** The prompts a history page holds, oldest first. */
function historyPrompts(body: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(HistoryPage))(body)
    .entries.flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "user")
    .map(messageText);
}

/** The prompts a prompt index holds, oldest first. */
function promptIndex(body: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(PromptIndex))(body).prompts.map(
    (prompt) => prompt.text,
  );
}

/** A route body as the flat JSON object these routes answer. */
function json(body: string): { readonly [key: string]: Schema.Json } {
  return Option.getOrElse(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(
      body,
    ),
    () => ({}),
  );
}

/** A prompt list, reduced to the two facts a route comparison needs. */
function summary(status: number, prompts: readonly string[]) {
  const latest = prompts.at(-1);

  return { status, count: prompts.length, ...(latest !== undefined && { latest }) };
}
