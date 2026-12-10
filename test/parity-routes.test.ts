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
 * either home. `PUT /:id/title` is one of the routes that still lives on `owner`, which refuses a
 * session that has a home (index.ts `refuseHomedSession`) — that refusal is recorded as the gap.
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
    const aborted = await read(home, `/api/sessions/${home.publicId}/abort`, "POST");

    const renamed = await read(home, `/api/sessions/${home.publicId}/title`, "PUT", {
      title: "Parity rename",
    });

    return {
      sent: { status: sent.status, accepted: accepted(await sent.text()) },
      transcript: { status: transcript.status, answers: answers(transcript.body) },
      // The first prompt is the spawn's own briefing, which names per-home ids: the route's answer
      // is compared by how many prompts it holds and the newest one's text.
      history: summary(history.status, historyPrompts(history.body)),
      prompts: summary(prompts.status, promptIndex(prompts.body)),
      aborted: { status: aborted.status, ...json(aborted.body) },
      renamed: { status: renamed.status, ...json(renamed.body) },
    };
  },
  {
    expectedGap: () => ({
      reason:
        "PUT /api/sessions/:id/title is served by owner, which refuses a session that has a home (`refuseHomedSession`, index.ts: 409 `Not available for this session yet`) because the rename writes owner's own `session-meta:<id>` for a colliding local conversation; a session object serves its own title",
      expect: {
        sent: { status: 202, accepted: true },
        transcript: {
          status: 200,
          answers: ["Hello from the worker", "Second answer from the worker"],
        },
        history: { status: 200, count: 2, latest: "Say it again" },
        prompts: { status: 200, count: 2, latest: "Say it again" },
        aborted: { status: 200, state: "aborted" },
        renamed: { status: 409, error: "Not available for this session yet" },
      },
    }),
    baseline: (observation) => {
      expect(observation.transcript).toEqual({
        status: 200,
        answers: ["Hello from the worker", "Second answer from the worker"],
      });
      // `previous` is the automatic title, a different feature: this scenario is the route's answer.
      expect(observation.renamed).toMatchObject({ status: 200, title: "Parity rename" });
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

/** A route body as the flat JSON object these two routes answer. */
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
