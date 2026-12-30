import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { homeKey } from "../src/session-home";
import { remoteFactsKey, remoteParentKey, type SessionFacts } from "../src/session-facts";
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

forEachHome(
  "the per-session routes answer the same from either home",
  async (home) => {
    home.script(
      scripted([{ say: "Hello from the worker" }, { say: "Second answer from the worker" }]),
    );

    await home.start("Say hello", { answer: "Hello from the worker" });

    const sent = await home.route("POST", `/api/sessions/${home.publicId}/messages`, {
      content: "Say it again",
      requestId: crypto.randomUUID(),
    });

    await home.settled("Second answer from the worker");

    const through = "?through=999999";
    const transcript = await read(home, `/api/sessions/${home.publicId}`);
    const history = await read(home, `/api/sessions/${home.publicId}/history${through}`);
    const prompts = await read(home, `/api/sessions/${home.publicId}/prompts${through}`);

    return {
      sent: { status: sent.status, accepted: accepted(await sent.text()) },
      transcript: { status: transcript.status, answers: answers(transcript.body) },

      history: summary(history.status, historyPrompts(history.body)),
      prompts: summary(prompts.status, promptIndex(prompts.body)),
    };
  },
  {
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

    const renamed = await read(home, `/api/sessions/${home.publicId}/title`, "PUT", {
      title: "Parity rename",
    });

    const archived = await read(home, `/api/sessions/${home.publicId}`, "PUT", { archived: true });

    const settings = await read(home, `/api/sessions/${home.publicId}/settings`, "PUT", {
      thinkingLevel: "high",
    });

    const row = await home.row(
      (settled) => settled.title === "Parity rename" && settled.archived === true,
    );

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

    const created = await home.startWeb("Say hello", {
      answer: "Hello from the web session",
      body: { workspace: { repository: "octocat/project" } },
    });

    const sent = await home.route("POST", `/api/sessions/${home.publicId}/messages`, {
      content: "Say it again",
      requestId: crypto.randomUUID(),
    });

    await home.settled("Second answer");

    const through = "?through=999999";
    const transcript = await read(home, `/api/sessions/${home.publicId}`);
    const history = await read(home, `/api/sessions/${home.publicId}/history${through}`);
    const prompts = await read(home, `/api/sessions/${home.publicId}/prompts${through}`);

    const renamed = await read(home, `/api/sessions/${home.publicId}/title`, "PUT", {
      title: "Parity rename",
    });

    const archived = await read(home, `/api/sessions/${home.publicId}`, "PUT", { archived: true });

    const settings = await read(home, `/api/sessions/${home.publicId}/settings`, "PUT", {
      thinkingLevel: "high",
    });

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

it("serves a homed session's row from its own object, field for field what owner answers", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

    await expect
      .poll(() => ownerStub().remoteFact(home.publicId), { timeout: 30_000, interval: 100 })
      .toBeDefined();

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

    expect(new Set(bodies).size).toBe(1);

    const after = await counted();
    const delta = (key: string) => (after[key] ?? 0) - (before[key] ?? 0);

    expect(delta("remoteSessionRow")).toBe(0);
    expect(delta("ownerServices.rowOrigin")).toBe(1);
    expect(delta("ownerServices.secrets")).toBe(3);
    expect(delta("ownerServices.rowPull")).toBe(0);

    const ownerRow = await ownerStub().remoteSessionRow(home.publicId);

    expect(ownerRow).toBeDefined();
    expect(JSON.parse(bodies[0] ?? "null")).toEqual(JSON.parse(JSON.stringify(ownerRow)));
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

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

    expect(delta("ownerServices.rowPull")).toBe(2);

    expect(
      await runInDurableObject(home.stub, (_, state) => state.storage.get(pullSummaryKey(pull))),
    ).toBeUndefined();
    expect(JSON.parse(bodies[0] ?? "null")).toMatchObject({
      pullRequest: { ...pull, state: "open", title: "Change" },
    });

    const ownerRow = await ownerStub().remoteSessionRow(home.publicId);

    expect(ownerRow).toBeDefined();
    expect(JSON.parse(bodies[0] ?? "null")).toEqual(JSON.parse(JSON.stringify(ownerRow)));
    expect(new Set(bodies).size).toBe(1);
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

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

        doc.config = workspaceConfig(
          { repository: `octocat/${REFRESH}`, ref: REFRESH },
          home.sandboxName(),
        );
      }, BACKGROUND_CONTEXT);
    });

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

    expect(JSON.parse(body)).toEqual(
      JSON.parse(JSON.stringify(await ownerStub().remoteSessionRow(home.publicId))),
    );
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

it("reads owner's secret list once per row request on an idle object", async () => {
  await prepare("session-object");

  const publicId = mintPublicId();
  const name = `session-${publicId}`;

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

  expect(delta("ownerServices.secrets")).toBe(1);

  expect(delta("ownerServices.rowOrigin")).toBe(1);

  expect(delta("remoteSessionRow")).toBe(0);
}, 60_000);

it("fails closed when owner's secret list cannot be read", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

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

it("masks a row with the secrets owner has now, not the borrow it took a minute ago", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    const secret = "value-saved-as-a-credential-later";

    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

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

    await runInDurableObject(ownerStub(), async (agent, state) => {
      await state.storage.put("credential:anthropic", { type: "api_key", key: secret });

      agent["redaction"]?.invalidate();
    });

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

    expect(JSON.parse(body)).toEqual(
      JSON.parse(JSON.stringify(await ownerStub().remoteSessionRow(home.publicId))),
    );
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

const copyKey = "credential:anthropic";

async function storeCopyCredential(secret: string) {
  await runInDurableObject(ownerStub(), async (agent, state) => {
    await state.storage.put(copyKey, { type: "api_key", key: secret });

    agent["redaction"]?.invalidate();
  });
}

const copiedFacts = (id: string) =>
  runInDurableObject(ownerStub(), (_, state) =>
    state.storage.get<SessionFacts>(remoteFactsKey(id)),
  );

const copiedList = (tag?: string) =>
  SELF.fetch("https://worker/api/sessions?scope=all", {
    headers: tag === undefined ? headers : { ...headers, "If-None-Match": tag },
  });

async function setListMode(mode: string | undefined) {
  await runInDurableObject(ownerStub(), (agent) => {
    agent["env"].DOLLY_TEST = mode;
  });
}

async function startCopiedOrchestrator(home: Home, area: string, answer: string) {
  home.script(scripted([{ say: answer }]));

  await home.startWeb(area, { orchestrator: true, answer });
  await runInDurableObject(home.stub, async (agent, state) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("No adopted conversation");

    const key = sessionMetadataKey(conversation);
    const metadata = await state.storage.get<SessionMetadata>(key);

    if (metadata === undefined) throw new Error("No orchestrator metadata");

    const { scopeDescription: _scope, ...legacy } = metadata;

    await state.storage.put(key, legacy);
  });
}

it("reads copied titles and areas with the current credential without changing the list baseline", async () => {
  await prepare("session-object");

  const home = new Home("session-object");
  const mode = env.DOLLY_TEST;
  const secret = "sample-credential-for-copied-rows";
  const area = `Routing ${secret}`;
  const title = `Review ${secret} later`;
  const expected = { title: "Review [redacted] later", area: "Routing [redacted]" };
  const localTitle = `Local ${secret.slice(0, 4)}`;
  const marker = "shorebird";

  try {
    await startCopiedOrchestrator(home, area, `Ready to review ${marker}`);

    const renamed = await home.route("PUT", `/api/sessions/${home.publicId}/title`, { title });

    expect(renamed.status).toBe(200);

    await expect
      .poll(() => copiedFacts(home.publicId))
      .toMatchObject({
        row: { title, area },
        running: false,
      });

    const copy = await copiedFacts(home.publicId);

    expect(copy?.seq).toBeGreaterThan(0);

    const owner = ownerStub();
    const local = await owner.createSession({});

    if (!("id" in local)) throw new Error("Could not create control session");

    expect(await owner.renameSession(local.id, localTitle)).toMatchObject({ title: localTitle });

    await setListMode("0");
    await (await copiedList()).text();

    const first = await copiedList();
    const tag = first.headers.get("ETag");

    if (tag === null) throw new Error("List has no validator");

    expect(first.status).toBe(200);
    expect(
      (await first.json<SavedSession[]>()).find((row) => row.id === home.publicId),
    ).toMatchObject({ title, area });

    const counts = first.headers.get("X-Dolly-Counts");

    const proof = () =>
      runInDurableObject(ownerStub(), (_, state) => state.storage.kv.get("session-list-proof:all"));

    const before = await proof();
    const info = vi.spyOn(console, "info");
    const warn = vi.spyOn(console, "warn");

    expect(before).toBeDefined();

    await storeCopyCredential(secret);

    expect.soft(await owner.sessionRow(home.publicId)).toMatchObject(expected);
    expect(info).toHaveBeenCalledWith(
      "session_list_serve",
      expect.objectContaining({ single: true, path: "live_fallback" }),
    );

    const ageBaseline = () =>
      runInDurableObject(owner, (agent) => {
        const held = agent["sessionsCache"].get("all");

        if (held === undefined) throw new Error("List baseline was not retained");

        agent["sessionsCache"].set("all", { ...held, builtAt: Date.now() - 60_000 });
      });

    for (const path of ["stored", "live_fallback"]) {
      if (path === "live_fallback") await ageBaseline();
      info.mockClear();

      const response = await copiedList();

      expect(response.status).toBe(200);
      expect(response.headers.get("ETag")).toBe(tag);
      expect(response.headers.get("X-Dolly-Counts")).toBe(counts);

      const rows = await response.json<SavedSession[]>();

      expect
        .soft(
          rows.find((row) => row.id === home.publicId),
          path,
        )
        .toMatchObject(expected);
      expect(rows.find((row) => row.id === local.id)).toMatchObject({ title: localTitle });
      expect(info).toHaveBeenCalledWith("session_list_serve", expect.objectContaining({ path }));
    }

    expect(await proof()).toEqual(before);

    expect.soft(await owner.remoteSessionRow(home.publicId)).toMatchObject(expected);

    const instructions = await home.route("GET", "/api/instructions");

    expect(instructions.status).toBe(200);
    expect.soft(await instructions.json()).toMatchObject({
      scopes: expect.arrayContaining([
        expect.objectContaining({ id: home.publicId, title: expected.title }),
      ]),
    });

    const unchanged = async () => {
      const response = await copiedList(tag);

      expect(response.status).toBe(304);
      expect(response.headers.get("ETag")).toBe(tag);
      expect(response.headers.get("X-Dolly-Counts")).toBe(counts);
      expect(await response.text()).toBe("");
    };

    await unchanged();
    await ageBaseline();

    info.mockClear();

    await unchanged();

    expect(info).toHaveBeenCalledWith(
      "session_list_serve",
      expect.objectContaining({
        path: "live_fallback",
        reason: "authoritative",
        baseline: "older_than_limit",
      }),
    );

    await abortAllDurableObjects();
    await setListMode("0");
    await unchanged();

    expect(await proof()).toEqual(before);
    expect(warn).not.toHaveBeenCalledWith("session_list_drift", expect.anything());
    expect(await copiedFacts(home.publicId)).toEqual(copy);

    const reader = new Home("session-object");

    const requests = [
      { action: "list_sessions" },
      { action: "search_sessions", query: marker, session: home.publicId },
      { action: "read_session", session: home.publicId },
    ] as const;

    reader.script(
      scripted([
        ...requests.map((request) => ({ call: { name: "dolly", arguments: () => request } })),
        { say: "Read the session" },
      ]),
    );

    await reader.startWeb("Find the review", { answer: "Read the session" });

    const results = await reader.toolResults();

    expect(results.map(({ tool, isError }) => ({ tool, isError }))).toEqual(
      requests.map(() => ({ tool: "dolly", isError: false })),
    );

    const projected = await Promise.all(
      requests.map((request) => ownerStub().selfQueryFor({ caller: reader.publicId, request })),
    );

    const answers = [
      {
        sessions: expect.arrayContaining([
          expect.objectContaining({ id: home.publicId, ...expected }),
        ]),
      },
      {
        hits: expect.arrayContaining([
          expect.objectContaining({ session: home.publicId, title: expected.title }),
        ]),
      },
      { session: { id: home.publicId, title: expected.title } },
    ];

    for (const [index, answer] of answers.entries()) {
      const result = results[index];

      if (result === undefined) throw new Error("Missing dolly tool result");

      expect.soft(projected[index]).toMatchObject({ ok: true, ...answer });
      expect.soft(json(result.text)).toMatchObject({ ok: true, ...answer });
    }

    expect(await copiedFacts(home.publicId)).toEqual(copy);
  } finally {
    await setListMode(mode);
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

it("masks copied rows when a list build races a new version", async () => {
  await prepare("session-object");

  const home = new Home("session-object");
  const secret = "sample-credential-for-list-race";
  const title = `Review ${secret}`;
  const area = `Routing ${secret}`;

  try {
    await startCopiedOrchestrator(home, area, "Ready");

    const renamed = await home.route("PUT", `/api/sessions/${home.publicId}/title`, { title });

    expect(renamed.status).toBe(200);
    await expect
      .poll(() => copiedFacts(home.publicId))
      .toMatchObject({ row: { title, area }, running: false });
    await storeCopyCredential(secret);

    const owner = ownerStub();

    await owner.sessionsPage("all");

    const { previous, raced } = await runInDurableObject(owner, async (agent) => {
      const build = agent["buildSessions"].bind(agent);

      agent["buildSessions"] = async (...args) => {
        agent["buildSessions"] = build;

        const result = await build(...args);

        agent["sessionsChanged"]("writer:credentials");

        return result;
      };

      return { previous: agent["sessionsVersion"], raced: await agent.sessionsPage("all") };
    });

    const after = await owner.sessionsPage("all");

    expect(raced).toMatchObject({ reason: "race", version: previous, notModified: false });
    expect(after.version).toBeGreaterThan(raced.version);
    expect(
      Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(SavedSession)))(raced.body).find(
        (row) => row.id === home.publicId,
      ),
    ).toMatchObject({
      title: "Review [redacted]",
      area: "Routing [redacted]",
    });
  } finally {
    vi.restoreAllMocks();
    await abortAllDurableObjects();
  }
}, 60_000);

it("masks every original range in the copied title and area", async () => {
  await prepare("session-object");

  const cases = [
    {
      text: "abcd at start, abcd inside, ends abcd",
      secrets: ["abcd"],
      result: "[redacted] at start, [redacted] inside, ends [redacted]",
    },
    { text: "abcdef", secrets: ["abcdef"], result: "[redacted]" },
    { text: "Cut abc", secrets: ["abcdef"], result: "Cut abc" },
    { text: "Cut abcd", secrets: ["abcdef"], result: "Cut [redacted]" },
    { text: "Cut abcde", secrets: ["abcdef", "abcd000"], result: "Cut [redacted]" },
    { text: "abcdef", secrets: ["abcd", "abcdef"], result: "[redacted]" },
    { text: "abcdef", secrets: ["abcdef", "abcd"], result: "[redacted]" },
    { text: "abcdef", secrets: ["abcd", "cdef"], result: "[redacted]" },
    { text: "abababa", secrets: ["ababa"], result: "[redacted]" },
    { text: "End abcde", secrets: ["abcdef", "cde"], result: "End [redacted]" },
    { text: "x".repeat(80), secrets: ["abcdef", ""], result: "x".repeat(80) },
    {
      text: "[redacted] abcdef",
      secrets: ["abcdef", "redacted"],
      result: "[[redacted]] [redacted]",
    },
    { text: "[redacted] abcdef", secrets: ["abcdef"], result: "[redacted] [redacted]" },
    { text: "z".repeat(75) + "abcde", secrets: ["abcdef"], result: "z".repeat(75) + "[redacted]" },
    {
      text: "z".repeat(76) + "abc🎈".slice(0, 4),
      secrets: ["abc🎈tail"],
      result: "z".repeat(76) + "[redacted]",
    },
    { text: "Original", secrets: [""], result: "Original" },
  ];

  const publicId = mintPublicId();

  try {
    await runInDurableObject(ownerStub(), async (agent) => {
      const redaction = agent["redaction"];

      if (redaction === undefined) throw new Error("Owner has no redaction service");

      const secrets = vi.spyOn(redaction, "current");

      agent["homesRecorded"] = true;

      for (const [index, { text, secrets: current, result }] of cases.entries()) {
        const at = Date.now();

        const saved = await agent["remoteFacts"].save({
          publicId,
          seq: index + 1,
          running: false,
          at,
          row: {
            id: publicId,
            title: text,
            area: text,
            model: "Example",
            repository: "",
            updatedAt: at,
          },
        });

        expect(saved.stored).toBe(true);
        secrets.mockResolvedValue(current);

        const row = await agent.remoteSessionRow(publicId);

        expect
          .soft(JSON.stringify([row?.title, row?.area]), JSON.stringify({ text, current }))
          .toBe(JSON.stringify([result, result]));
      }
    });
  } finally {
    vi.restoreAllMocks();
    await abortAllDurableObjects();
  }
}, 60_000);

it("masks a queued copied row using the credential at send time without reordering frames", async () => {
  await prepare("session-object");

  const home = new Home("session-object");
  const owner = ownerStub();
  const secret = "sample-credential-for-row-frame";
  const area = `Routing ${secret}`;
  let socket: WebSocket | null = null;

  try {
    await startCopiedOrchestrator(home, "Routing", "Ready");

    const renamed = await home.route("PUT", `/api/sessions/${home.publicId}/title`, {
      title: "Ready for review",
    });

    expect(renamed.status).toBe(200);

    await expect
      .poll(() => copiedFacts(home.publicId))
      .toMatchObject({
        row: { title: "Ready for review", area: "Routing" },
        running: false,
      });

    const copy = await copiedFacts(home.publicId);

    if (copy === undefined) throw new Error("No copied row");

    await (await copiedList()).text();

    const response = await SELF.fetch("https://worker/api/events", {
      headers: { ...headers, Upgrade: "websocket" },
    });

    expect(response.status).toBe(101);

    socket = response.webSocket;

    if (socket === null) throw new Error("No session feed socket");

    const frames: Array<{
      type: string;
      version: number;
      previous?: number;
      rows?: SavedSession[];
    }> = [];

    socket.accept();
    socket.addEventListener("message", (event) => {
      frames.push(JSON.parse(String(event.data)));
    });

    const first = await runInDurableObject(owner, async (agent) => {
      const previous = agent["sessionsVersion"];

      expect(
        await agent.sessionFacts({
          ...copy,
          seq: copy.seq + 1,
          row: { ...copy.row, title: "First frame" },
        }),
      ).toMatchObject({ stored: true });

      return { previous, version: agent["sessionsVersion"] };
    });

    await expect.poll(() => frames.length).toBe(1);

    const second = await runInDurableObject(owner, async (agent, state) => {
      const feed = agent["sessionsFeed"];

      feed["lastAnnouncedAt"] = Date.now();

      expect(
        await agent.sessionFacts({
          ...copy,
          seq: copy.seq + 2,
          row: { ...copy.row, title: `Second ${secret}`, area },
        }),
      ).toMatchObject({ stored: true });

      expect(feed["pending"]?.rows.get(home.publicId)).toMatchObject({
        title: `Second ${secret}`,
        area,
      });

      await state.storage.put(copyKey, { type: "api_key", key: secret });

      agent["redaction"]?.invalidate();

      return agent["sessionsVersion"];
    });

    await expect.poll(() => frames.length, { timeout: 3_000 }).toBe(2);

    expect(first.version).toBeGreaterThan(first.previous);
    expect(second).toBeGreaterThan(first.version);
    expect(frames).toMatchObject([
      {
        type: "sessions",
        ...first,
        rows: [{ id: home.publicId, title: "First frame", area: "Routing" }],
      },
      {
        type: "sessions",
        previous: first.version,
        version: second,
        rows: [{ id: home.publicId, title: "Second [redacted]", area: "Routing [redacted]" }],
      },
    ]);
    expect(await copiedFacts(home.publicId)).toMatchObject({
      seq: copy.seq + 2,
      row: { title: `Second ${secret}`, area },
    });
  } finally {
    socket?.close();
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

it.each(["resolves", "rejects"] as const)(
  "keeps copied row frames in order when the first credential read is slow and %s",
  async (outcome) => {
    await prepare("session-object");

    const home = new Home("session-object");
    const owner = ownerStub();
    const secret = "sample-credential-for-ordered-frames";
    let socket: WebSocket | null = null;

    try {
      await startCopiedOrchestrator(home, "Routing", "Ready");
      await expect.poll(() => copiedFacts(home.publicId)).toMatchObject({ running: false });

      const copy = await copiedFacts(home.publicId);

      if (copy === undefined) throw new Error("No copied row");

      const response = await SELF.fetch("https://worker/api/events", {
        headers: { ...headers, Upgrade: "websocket" },
      });

      expect(response.status).toBe(101);

      socket = response.webSocket;

      if (socket === null) throw new Error("No session feed socket");

      const frames: unknown[] = [];

      socket.accept();
      socket.addEventListener("message", (event) => {
        frames.push(JSON.parse(String(event.data)));
      });

      const previous = await runInDurableObject(owner, async (agent) => {
        const redaction = agent["redaction"];

        if (redaction === undefined) throw new Error("Owner has no redaction service");

        const delayed = Promise.withResolvers<readonly string[]>();

        const current = vi
          .spyOn(redaction, "current")
          .mockImplementationOnce(() => delayed.promise)
          .mockResolvedValue([secret]);

        const feed = agent["sessionsFeed"];
        const baseline = agent["sessionsVersion"];

        const announce = (version: number, title: string) => {
          feed["lastAnnouncedAt"] = 0;
          feed.announce({
            previous: version - 1,
            version,
            rows: [{ ...copy.row, title: `${title} ${secret}`, area: `Routing ${secret}` }],
          });
        };

        announce(baseline + 1, "First");

        await new Promise((resolve) => setTimeout(resolve, 0));

        const started = current.mock.calls.length;

        announce(baseline + 2, "Second");

        await new Promise((resolve) => setTimeout(resolve, 0));

        if (started > 0 && outcome === "rejects")
          delayed.reject(new Error("Credential read unavailable"));
        else delayed.resolve([secret]);

        return { baseline, started };
      });

      await expect.poll(() => frames.length, { timeout: 3_000 }).toBe(2);

      const { baseline, started } = previous;

      expect.soft(started).toBe(1);

      if (outcome === "rejects") {
        expect.soft(frames[0]).toEqual({ type: "sessions", version: baseline + 1 });
      } else {
        expect.soft(frames[0]).toMatchObject({
          type: "sessions",
          previous: baseline,
          version: baseline + 1,
          rows: [{ id: home.publicId, title: "First [redacted]", area: "Routing [redacted]" }],
        });
      }

      expect.soft(frames[1]).toMatchObject({
        type: "sessions",
        previous: baseline + 1,
        version: baseline + 2,
        rows: [{ id: home.publicId, title: "Second [redacted]", area: "Routing [redacted]" }],
      });
    } finally {
      socket?.close();
      vi.restoreAllMocks();
      await abortAllDurableObjects();
    }
  },
  60_000,
);

it("answers a chief's child row from its own workspace, as owner does", async () => {
  await prepare("session-object");

  const home = new Home("session-object");

  try {
    home.script(scripted([{ say: "Investigated it" }]));

    await home.start("Investigate it", { answer: "Investigated it" });

    const ownWorkspace = crypto.randomUUID();

    // SAFETY: a session object's adopted conversation is a Pi conversation id.
    const childConversation = Number(home.localConversationId()) as ConversationId;
    // SAFETY: the parent's conversation id is the number `createSession` minted (a Pi conversation).
    const chiefConversation = Number(home.parentConversation()) as ConversationId;

    await runInDurableObject(home.stub, async (agent) => {
      const key = sessionMetadataKey(childConversation);
      const metadata = (await agent["ctx"].storage.get<SessionMetadata>(key)) ?? {};

      await agent["ctx"].storage.put(key, { ...metadata, workspaceId: ownWorkspace });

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

    const chiefWorkspace = await runInDurableObject(ownerStub(), async (_, state) => {
      const metadata = await state.storage.get<SessionMetadata>(
        sessionMetadataKey(chiefConversation),
      );

      return metadata?.workspaceId ?? home.parent;
    });

    expect(row.parentId).toBe(home.parent);
    expect(row.workspaceId).toBe(ownWorkspace);
    expect(row.workspaceId).not.toBe(chiefWorkspace);

    expect(row.automation).toBeUndefined();

    expect(JSON.parse(JSON.stringify(row))).toEqual(
      JSON.parse(JSON.stringify(await ownerStub().remoteSessionRow(home.publicId))),
    );
  } finally {
    await abortAllDurableObjects();
    vi.restoreAllMocks();
  }
}, 60_000);

forEachHome(
  "the row route reports the same parent, workspace and markers in either home",
  async (home) => {
    home.script(scripted([{ say: "Hello from the worker" }]));

    await home.start("Say hello", { answer: "Hello from the worker" });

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
    baseline: (observation) => {
      expect(observation).toEqual({
        id: "the session",
        parentId: "the parent",

        workspaceId: "<id>",
        joinsParentWorkspace: true,
        repository: "octocat/project",

        automation: "review",
        archived: false,
        kept: null,
        running: false,
      });
    },
  },
);

async function rowOf(home: Home): Promise<SavedSession | undefined> {
  const response = await home.route("GET", `/api/sessions/${home.publicId}/row`);

  if (response.status !== 200) return undefined;

  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(SavedSession))(
    await response.text(),
  );

  return Option.isNone(parsed) ? undefined : parsed.value;
}

async function read(
  home: Home,
  path: string,
  method = "GET",
  body?: Schema.Json,
): Promise<{ status: number; body: string }> {
  const response = await home.route(method, path, body);

  return { status: response.status, body: await response.text() };
}

const Submission = Schema.Struct({ submissionId: Schema.optional(Schema.Number) });

function accepted(body: string) {
  return Schema.decodeUnknownOption(Schema.fromJsonString(Submission))(body).pipe(
    Option.exists((parsed) => parsed.submissionId !== undefined),
  );
}

function answers(body: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(body)
    .entries.flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "assistant")
    .map(messageText)
    .filter((text) => text.length > 0);
}

function historyPrompts(body: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(HistoryPage))(body)
    .entries.flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "user")
    .map(messageText);
}

function promptIndex(body: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(PromptIndex))(body).prompts.map(
    (prompt) => prompt.text,
  );
}

function json(body: string): { readonly [key: string]: Schema.Json } {
  return Option.getOrElse(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(
      body,
    ),
    () => ({}),
  );
}

function summary(status: number, prompts: readonly string[]) {
  const latest = prompts.at(-1);

  return { status, count: prompts.length, ...(latest !== undefined && { latest }) };
}
