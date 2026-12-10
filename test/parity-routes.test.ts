import { expect } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HistoryPage, PromptIndex, Snapshot } from "../src/transcript";
import { forEachHome, messageText, scripted, type Home } from "./parity";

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
