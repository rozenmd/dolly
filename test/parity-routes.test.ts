import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { homeKey } from "../src/session-home";
import { remoteParentKey } from "../src/session-facts";
import { mintPublicId } from "../src/session-id";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { reportTotals, type RowsReport } from "../src/rows-meter";
import { SavedSession } from "../src/session-contracts";
import { pullSummaryKey } from "../src/pull-summary";
import { HistoryPage, PromptIndex, Snapshot } from "../src/transcript";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { headers } from "./session";
import {
  forEachHome,
  Home,
  messageText,
  ownerStub,
  prepare,
  REFRESH,
  scripted,
  whoIs,
} from "./parity";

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

forEachHome(
  "a session started from the web app answers the same from either home",
  async (home) => {
    home.script(scripted([{ say: "Hello from the web session" }, { say: "Second answer" }]));

    // The composer's own start: `POST /api/sessions` with the checkout it asks for, in whichever
    // home this scenario runs (`startWeb`). Then the first prompt, then a second turn the way the
    // web app sends one.
    const created = await home.startWeb("Say hello", {
      answer: "Hello from the web session",
      body: { workspace: { repository: "octocat/project" } },
    });

    const sent = await home.route("POST", `/api/sessions/${home.publicId}/messages`, {
      content: "Say it again",
      requestId: crypto.randomUUID(),
    });

    await home.settled("Second answer");

    // The page's reads: the transcript, its history, the prompt index.
    const through = "?through=999999";
    const transcript = await read(home, `/api/sessions/${home.publicId}`);
    const history = await read(home, `/api/sessions/${home.publicId}/history${through}`);
    const prompts = await read(home, `/api/sessions/${home.publicId}/prompts${through}`);

    // The sidebar's own choices, then the row they move — read through the route the web app reads,
    // once the push that carries them has landed.
    const renamed = await read(home, `/api/sessions/${home.publicId}/title`, "PUT", {
      title: "Parity rename",
    });

    const archived = await read(home, `/api/sessions/${home.publicId}`, "PUT", { archived: true });

    const settings = await read(home, `/api/sessions/${home.publicId}/settings`, "PUT", {
      thinkingLevel: "high",
    });

    // The route's own answer, not the harness's `row()`: the sidebar shape drops `workspaceId`,
    // which is one of the fields this scenario is about.
    let row: SavedSession | undefined;

    await expect
      .poll(
        async () => {
          row = await rowOf(home);

          return row !== undefined && row.title === "Parity rename" && row.archived === true;
        },
        { timeout: 20_000, interval: 100 },
      )
      .toBe(true);

    if (row === undefined) throw new Error(`no sidebar row for ${home.publicId}`);

    return {
      // The start's own answer: both homes must produce the same body, and the id is the only field
      // that may differ (it is normalised like every other id).
      created: {
        status: created.status,
        fields: Object.keys(created.body).sort(),
        model: created.body["model"] ?? null,
        thinkingLevel: created.body["thinkingLevel"] ?? null,
        speed: created.body["speed"] ?? null,
        autoFallback: created.body["autoFallback"] ?? null,
      },
      sent: { status: sent.status, accepted: accepted(await sent.text()) },
      transcript: { status: transcript.status, answers: answers(transcript.body) },
      history: summary(history.status, historyPrompts(history.body)),
      prompts: summary(prompts.status, promptIndex(prompts.body)),
      renamed: { status: renamed.status, title: json(renamed.body)["title"] ?? null },
      settings: {
        status: settings.status,
        thinkingLevel: json(settings.body)["thinkingLevel"] ?? null,
      },
      archived: { status: archived.status, archived: row.archived === true },
      row: {
        id: row.id === home.publicId ? "the session" : "another session",
        parentId: row.parentId === undefined ? null : "a parent",
        // The workspace the row reports: a session `owner` hosts follows its own metadata, and one
        // in an object of its own keeps its own workspace (`#333`), so both name the same one.
        workspaceId: row.workspaceId === undefined ? null : "a workspace",
        repository: row.repository,
        automation: row.automation ?? null,
        kept: row.kept ?? null,
        running: row.running ?? null,
      },
    };
  },
  {
    baseline: (observation) => {
      expect(observation.created).toEqual({
        status: 201,
        fields: ["autoFallback", "id", "model", "speed", "thinkingLevel", "workspaceId"],
        model: "gpt-6-luna",
        thinkingLevel: "medium",
        speed: "standard",
        autoFallback: true,
      });
      expect(observation.sent).toEqual({ status: 202, accepted: true });
      expect(observation.transcript).toEqual({
        status: 200,
        answers: ["Hello from the web session", "Second answer"],
      });
      expect(observation.history).toEqual({ status: 200, count: 2, latest: "Say it again" });
      expect(observation.prompts).toEqual({ status: 200, count: 2, latest: "Say it again" });
      expect(observation.renamed).toEqual({ status: 200, title: "Parity rename" });
      expect(observation.settings).toEqual({ status: 200, thinkingLevel: "high" });
      expect(observation.archived).toEqual({ status: 200, archived: true });
      expect(observation.row).toEqual({
        id: "the session",
        parentId: null,
        workspaceId: "a workspace",
        repository: "octocat/project",
        automation: null,
        kept: null,
        running: false,
      });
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

    // The counters `owner` keeps for exactly this (rows-meter.ts), around the reads only: the spawn
    // and its titles read the list too, and none of that is this route's cost.
    const counted = async () => {
      await runInDurableObject(ownerStub(), (agent) => agent["rows"].flush());

      const report = await home.route("GET", "/api/debug/rows?hours=1");

      expect(report.status).toBe(200);

      // SAFETY: the body is the debug route's own `RowsReport` (rows-meter.ts).
      return reportTotals((await report.json()) as RowsReport).calls;
    };

    const before = await counted();
    const bodies: string[] = [];

    for (let read = 0; read < 3; read++) {
      const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

      expect(response.status).toBe(200);
      bodies.push(await response.text());
    }

    // One row, whoever asked and however often: the object answers from its own state.
    expect(new Set(bodies).size).toBe(1);

    const after = await counted();
    const delta = (key: string) => (after[key] ?? 0) - (before[key] ?? 0);

    // `owner` answered no row for any of the three reads, was asked for the object's row origin once,
    // and each read masked with one fresh list, and no second, borrowed one. The row names no pull
    // request, so `owner` was never asked for one either: a PR-less read costs no such RPC.
    expect(delta("remoteSessionRow")).toBe(0);
    expect(delta("ownerServices.rowOrigin")).toBe(1);
    expect(delta("ownerServices.secrets")).toBe(3);
    expect(delta("ownerServices.rowPull")).toBe(0);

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
 * The other half of the row route's cost: a row that *does* name a pull request asks `owner` for
 * its cached GitHub read (`OwnerServices.rowPull`), once per request — never cached, because the
 * readiness it answers expires — and merges it exactly as `owner.remoteSessionRow` does. The
 * session's own storage never holds `pull-summary:`, so the merge can only come from that answer.
 */
it("asks owner once per row read for a pull request's cached read", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    const conversation = home.localConversationId();

    const pull = {
      repository: "octocat/project",
      number: 12,
      url: "https://github.com/octocat/project/pull/12",
    };

    // What a real open writes: the session's own record of the pull request, `owner`'s claim on it
    // (the only thing that lets a push keep it) and the cached read the list would have stored.
    await runInDurableObject(home.stub, (_, state) =>
      state.storage.put(`session-created-pr:${conversation}`, pull),
    );
    await runInDurableObject(ownerStub(), (_, state) =>
      state.storage.put({
        [`pr-owner:${pull.repository}#${pull.number}`]: home.publicId,
        [pullSummaryKey(pull)]: {
          summary: { state: "open", title: "Change" },
          checked: Date.now(),
        },
      }),
    );

    // The push is what `owner` merges for the list, and `remoteSessionRow` reads the same facts.
    await home.stub.refreshSidebarFacts();

    await expect
      .poll(async () => (await ownerStub().remoteFact(home.publicId))?.row.pullRequest?.number, {
        timeout: 30_000,
        interval: 100,
      })
      .toBe(pull.number);

    const counted = async () => {
      await runInDurableObject(ownerStub(), (agent) => agent["rows"].flush());

      const report = await home.route("GET", "/api/debug/rows?hours=1");

      expect(report.status).toBe(200);

      // SAFETY: the body is the debug route's own `RowsReport` (rows-meter.ts).
      return reportTotals((await report.json()) as RowsReport).calls;
    };

    const before = await counted();
    const bodies: string[] = [];

    for (let read = 0; read < 2; read++) {
      const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

      expect(response.status).toBe(200);
      bodies.push(await response.text());
    }

    const after = await counted();
    const delta = (key: string) => (after[key] ?? 0) - (before[key] ?? 0);

    // One ask per read, never one cached for the instance: the readiness behind it expires.
    expect(delta("ownerServices.rowPull")).toBe(2);

    // The cached read came from `owner`: the object has none of its own to merge.
    expect(
      await runInDurableObject(home.stub, (_, state) => state.storage.get(pullSummaryKey(pull))),
    ).toBeUndefined();
    expect(JSON.parse(bodies[0] ?? "null")).toMatchObject({
      pullRequest: { ...pull, state: "open", title: "Change" },
    });

    // And the route equals `owner`'s reference answer for the same facts and cached read.
    const ownerRow = await ownerStub().remoteSessionRow(home.publicId);

    expect(ownerRow).toBeDefined();
    expect(JSON.parse(bodies[0] ?? "null")).toEqual(JSON.parse(JSON.stringify(ownerRow)));
    expect(new Set(bodies).size).toBe(1);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

/**
 * The masking that does not come from the builder.
 *
 * `buildSessionRow` masks what it reads through its secrets (a title, a status line, the activity),
 * but it copies `repository` and `ref` straight from workspace config. `owner` has always masked
 * those when it stores a push (`redactFacts`), and the route read that stored copy, so they reached
 * the browser redacted; a route that served the object's fresh build would return them in the clear.
 * This writes a value `owner` holds as a secret into both fields, then reads the route.
 */
it("masks the row fields only owner's facts sanitizer masks", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    // SAFETY: a session object's adopted conversation is a Pi conversation id.
    const conversation = Number(home.localConversationId()) as ConversationId;

    await runInDurableObject(home.stub, async (agent) => {
      await agent["harness"].commit(async (tx) => {
        const doc = await tx.doc(ConversationWorkspace, conversation);

        // `REFRESH` is the refresh token `prepare` seeds, so it is in `owner`'s redaction list and
        // is not caught by `redact`'s own patterns: only the list masks it.
        doc.config = workspaceConfig(
          { repository: `octocat/${REFRESH}`, ref: REFRESH },
          home.sandboxName(),
        );
      }, BACKGROUND_CONTEXT);
    });

    // `owner` masks every push before storing it, so this waits for the masked copy to be stored.
    await expect
      .poll(async () => (await ownerStub().remoteFact(home.publicId))?.row.repository, {
        timeout: 30_000,
        interval: 100,
      })
      .toBe("octocat/[redacted]");

    const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

    expect(response.status).toBe(200);

    const body = await response.text();

    expect(body).not.toContain(REFRESH);
    expect(JSON.parse(body)).toMatchObject({
      repository: "octocat/[redacted]",
      ref: "[redacted]",
    });
    // And field for field what `owner` answers for the same session, masking included.
    expect(JSON.parse(body)).toEqual(
      JSON.parse(JSON.stringify(await ownerStub().remoteSessionRow(home.publicId))),
    );
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

/**
 * The cost of one row request on an object that has been idle: its borrow is cold (this route is not
 * polled, so the request usually arrives long after the last push), and the row is masked with a
 * fresh list read once. The builder must use that list rather than taking its own borrow, or the
 * request would pay two `ownerServices.secrets` calls on `owner`.
 *
 * The object is adopted directly and never `published`, so no facts push runs at all and every
 * counted call belongs to the request.
 */
it("reads owner's secret list once per row request on an idle object", async () => {
  await prepare("session-object");

  const publicId = mintPublicId();
  const name = `session-${publicId}`;

  // The records a spawn writes, and nothing else: no push loop runs for this object.
  await runInDurableObject(ownerStub(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: name,
      [remoteParentKey(publicId)]: "parent-session",
      "homes:any": true,
    }),
  );

  await env.AGENT.getByName(name).adopt({
    publicId,
    spawnKey: crypto.randomUUID(),
    model: "gpt-6-luna",
  });

  // The borrow was never taken: nothing warm could hide a second read.
  const borrowed = await runInDurableObject(env.AGENT.getByName(name), (agent) => ({
    borrow: agent["borrowedSecrets"],
  }));

  expect(borrowed.borrow).toBeUndefined();

  const counts = async () => {
    await runInDurableObject(ownerStub(), (agent) => agent["rows"].flush());

    const response = await SELF.fetch("https://worker/api/debug/rows?hours=1", { headers });

    expect(response.status).toBe(200);

    // SAFETY: the body is the debug route's own `RowsReport` (rows-meter.ts).
    return reportTotals((await response.json()) as RowsReport).calls;
  };

  const before = await counts();

  const row = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(row.status).toBe(200);
  expect(await row.json()).toMatchObject({ id: publicId });

  const after = await counts();
  const delta = (key: string) => (after[key] ?? 0) - (before[key] ?? 0);

  // One fresh list for the request: the build does not borrow a second time.
  expect(delta("ownerServices.secrets")).toBe(1);
  // And the origin is still asked once per object instance, never per request.
  expect(delta("ownerServices.rowOrigin")).toBe(1);
  // The stored-facts answer is not consulted.
  expect(delta("remoteSessionRow")).toBe(0);
}, 60_000);

/**
 * What the route answers when it cannot read the secret list, which is the one thing that must never
 * be served stale *and* unmasked: it fails closed. `titleSecrets` in a session object is a read from
 * `owner` (`ownerServices.secrets`), so a broken control plane fails the row read rather than serving
 * a row whose title was never masked — the same 502 every other route answers when its operation
 * fails, and no body that could carry the title.
 */
it("fails closed when owner's secret list cannot be read", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    // A secrets read that rejects, at the seam the object reads it through (`ownerServices.secrets`,
    // an RPC to `owner` in production): the failure the route has to survive, as opposed to a missing
    // method or a missing key.
    await runInDurableObject(home.stub, async (agent) => {
      Object.assign(agent["ownerServices"], {
        secrets: () => Promise.reject(new Error("owner is unavailable")),
      });
    });

    const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);
    const body = await response.text();

    expect(response.status).toBe(502);
    expect(body).not.toContain("Say hello");
    expect(JSON.parse(body)).toEqual({ error: "Request failed; check Worker logs" });
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

/**
 * The list a row is masked with has to be the one `owner` has now, not the one the object borrowed a
 * minute ago for its facts push.
 *
 * The title carries a plain token while nobody holds it as a secret. `owner` then saves that token
 * as a credential, and the next push is masked with it on receipt — so `owner`'s copy of the row is
 * masked. A route that masked with the object's warm borrow (taken before the credential existed)
 * would serve the token in the clear, which is the one difference a deep link could show against the
 * sidebar.
 */
it("masks a row with the secrets owner has now, not the borrow it took a minute ago", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    const secret = "value-saved-as-a-credential-later";

    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    // The title carries the value while it is not a secret: nothing masks it yet.
    const titled = await home.route("PUT", `/api/sessions/${home.publicId}/title`, {
      title: `Investigation of ${secret}`,
    });

    expect(titled.status).toBe(200);

    await expect
      .poll(async () => (await ownerStub().remoteFact(home.publicId))?.row.title, {
        timeout: 30_000,
        interval: 100,
      })
      .toBe(`Investigation of ${secret}`);

    // The object's borrow for its facts push is warm by now (it pushed for the rename). Saving the
    // value as an api-key credential puts it in `owner`'s list — and not in that warm borrow. The
    // invalidation is the half of a save that keeps `owner`'s own list current (redaction-secrets.ts):
    // a credential is written through `Credentials`, which calls it, so writing storage directly has
    // to do it here.
    await runInDurableObject(ownerStub(), async (agent, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: secret });

      agent["redaction"]?.invalidate();
    });

    // One more change so `owner` re-masks a push with its new list: its copy of the row is masked.
    const archived = await home.route("PUT", `/api/sessions/${home.publicId}`, { archived: true });

    expect(archived.status).toBe(200);

    await expect
      .poll(async () => (await ownerStub().remoteFact(home.publicId))?.row.title, {
        timeout: 30_000,
        interval: 100,
      })
      .toBe("Investigation of [redacted]");

    const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

    expect(response.status).toBe(200);

    const body = await response.text();

    expect(body).not.toContain(secret);
    expect(JSON.parse(body)).toMatchObject({ title: "Investigation of [redacted]" });
    // Field for field what `owner` answers for the same session: masked, with the current list.
    expect(JSON.parse(body)).toEqual(
      JSON.parse(JSON.stringify(await ownerStub().remoteSessionRow(home.publicId))),
    );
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
 * The fixture is what `owner` reads: a real `ChiefRecord` (chief.ts) for the parent, and a workspace
 * of its own on the child, as a worker the chief spawns gets at spawn. Both are written before the
 * route is first read, because the object asks `owner` for its row origin once per instance, on the
 * first row request.
 */
it("answers a chief's child row from its own workspace, as owner does", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Investigated it" }]));

    await home.start("Investigate it", { answer: "Investigated it" });

    // A workspace of the delegation's own: without it the child would share the parent's, which it
    // joined at spawn while the parent was not yet the chief. Not a session id.
    const ownWorkspace = crypto.randomUUID();

    // SAFETY: a session object's adopted conversation is a Pi conversation id.
    const childConversation = Number(home.localConversationId()) as ConversationId;
    // SAFETY: the parent's conversation id is the number `createSession` minted (a Pi conversation).
    const chiefConversation = Number(home.parentConversation()) as ConversationId;

    await runInDurableObject(home.stub, async (agent) => {
      const key = sessionMetadataKey(childConversation);
      const metadata = (await agent["ctx"].storage.get<SessionMetadata>(key)) ?? {};

      await agent["ctx"].storage.put(key, { ...metadata, workspaceId: ownWorkspace });

      // A read-only checkout, as a review delegation has: the worker's own build marks that as an
      // automatic review, because it cannot see that its parent is the chief of staff.
      await agent["harness"].commit(async (tx) => {
        const doc = await tx.doc(ConversationWorkspace, childConversation);

        doc.config = workspaceConfig(
          { repository: "octocat/project", ref: "main" },
          home.sandboxName(),
          { readOnly: true },
        );
      }, BACKGROUND_CONTEXT);
    });

    const chief: ChiefRecord = { session: home.parent, conversation: chiefConversation };

    await runInDurableObject(ownerStub(), (_, state) => state.storage.put(CHIEF_KEY, chief));

    // `owner`'s answer is built from the pushed facts, so wait for the push to carry both.
    await expect
      .poll(async () => (await ownerStub().remoteFact(home.publicId))?.row.workspaceId, {
        timeout: 30_000,
        interval: 100,
      })
      .toBe(ownWorkspace);

    const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

    expect(response.status).toBe(200);

    const row = await response.json<{
      automation?: string;
      parentId?: string;
      workspaceId?: string;
    }>();

    // The chief's child, with a workspace of its own. The parent's recorded workspace is what the
    // other branch of `remoteRowAtOrigin` would have joined instead (`parentWorkspaceId`, falling
    // back to the parent's id), so the two branches answer differently here.
    const chiefWorkspace = await runInDurableObject(ownerStub(), async (_, state) => {
      const metadata = await state.storage.get<SessionMetadata>(
        sessionMetadataKey(chiefConversation),
      );

      return metadata?.workspaceId ?? home.parent;
    });

    expect(row.parentId).toBe(home.parent);
    expect(row.workspaceId).toBe(ownWorkspace);
    expect(row.workspaceId).not.toBe(chiefWorkspace);
    // The review marker a read-only worker's own build sets is not on a chief's delegation, exactly
    // as `owner` answers for a local one (`test/chief.test.ts`).
    expect(row.automation).toBeUndefined();
    // And field for field what `owner` answers for the same session.
    expect(JSON.parse(JSON.stringify(row))).toEqual(
      JSON.parse(JSON.stringify(await ownerStub().remoteSessionRow(home.publicId))),
    );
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

    // A read-only checkout with a repository: what makes a worker's row an automatic review, which
    // is a row field the route decides (`remoteRowAtOrigin`), so both homes must answer it.
    await runInDurableObject(home.stub, async (agent) => {
      // SAFETY: the session this home hosts is one Pi conversation id (owner's own in `owner`).
      const conversation = Number(home.localConversationId()) as ConversationId;

      await agent["harness"].commit(async (tx) => {
        const doc = await tx.doc(ConversationWorkspace, conversation);

        doc.config = workspaceConfig(
          { repository: "octocat/project", ref: "main" },
          home.sandboxName(),
          { readOnly: true },
        );
      }, BACKGROUND_CONTEXT);
    });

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
      repository: row.repository,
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
        repository: "octocat/project",
        // A read-only worker under a parent that is not the chief is an automatic review, whichever
        // object builds the row.
        automation: "review",
        archived: false,
        kept: null,
        running: false,
      });
    },
  },
);

/** The sidebar row `owner` serves for the scenario's session, or undefined while it serves none. */
async function rowOf(home: Home): Promise<SavedSession | undefined> {
  const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

  if (response.status !== 200) return undefined;

  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(SavedSession))(
    await response.text(),
  );

  return Option.isNone(parsed) ? undefined : parsed.value;
}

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
