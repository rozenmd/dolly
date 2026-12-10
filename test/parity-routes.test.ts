import { expect } from "vite-plus/test";
import { forEachHome, scripted, type Home } from "./parity";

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
      scripted([
        { say: "Hello from the worker" },
        { say: "Second answer from the worker" },
      ]),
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
      history: summary(history.status, promptsOf(history.body)),
      prompts: summary(prompts.status, promptsOf(prompts.body)),
      aborted: { status: aborted.status, ...JSON.parse(aborted.body || "{}") },
      renamed: { status: renamed.status, ...JSON.parse(renamed.body || "{}") },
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
  body?: unknown,
): Promise<{ status: number; body: string }> {
  const response = await home.route(method, path, body);

  return { status: response.status, body: await response.text() };
}

/** Whether the messages route accepted the turn: the submission it answers with. */
function accepted(body: string) {
  const parsed = JSON.parse(body || "{}") as { submissionId?: number };

  return parsed.submissionId !== undefined;
}

/** The assistant answers a transcript body holds, in order. */
function answers(body: string) {
  const snapshot = JSON.parse(body || "{}") as {
    entries?: { model?: { role: string; content: unknown }[] }[];
  };

  return (snapshot.entries ?? [])
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "assistant")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : (message.content as { text?: string }[]).map((block) => block.text ?? "").join(""),
    )
    .filter((text) => text.length > 0);
}

/** What a history page or a prompt index holds: how many prompts, and the newest one. */
function promptsOf(body: string): string[] {
  const parsed = JSON.parse(body || "{}") as {
    prompts?: { text: string }[];
    entries?: { model?: { role: string; content: unknown }[] }[];
  };

  if (parsed.prompts !== undefined) return parsed.prompts.map((prompt) => prompt.text);

  return (parsed.entries ?? [])
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : (message.content as { text?: string }[]).map((block) => block.text ?? "").join(""),
    );
}

/** A prompt list, reduced to the two facts a route comparison needs. */
function summary(status: number, prompts: readonly string[]) {
  return { status, count: prompts.length, latest: prompts.at(-1) };
}
