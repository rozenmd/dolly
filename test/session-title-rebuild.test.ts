import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryDraft, EntryId } from "@earendil-works/pi-durable";
import type { UserMessage } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { SavedSession } from "../src/session-contracts";
import { CHIEF_KEY } from "../src/chief";
import { sessionMetadataKey } from "../src/model-defaults";
import { headers, signIn } from "./session";

const owner = () => env.AGENT.getByName("owner");
const testSetting = env.DOLLY_TEST;
const origin = "https://worker";

const production = () =>
  runInDurableObject(owner(), (agent) => {
    agent["env"].DOLLY_TEST = "0";
  });

const cold = async () => {
  await abortAllDurableObjects();
  await production();
};

beforeEach(async () => {
  await signIn();
  await production();
  const chief = await seed([]);
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(CHIEF_KEY, { session: chief.id, conversation: chief.conversation }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runInDurableObject(owner(), (agent) => {
    agent["env"].DOLLY_TEST = testSetting;
  });
});

const summaryKey = (id: ConversationId) => `session-transcript-summary:${id}`;
const promptTail = "Fixture details beyond the title";
const lineTail = "Fixture details beyond the character limit";
const unused = "synthetic-fixture-unrelated-secret";
const mask = "[redacted]";

const pull = {
  repository: "octocat/fixture",
  number: 42,
  url: "https://github.com/octocat/fixture/pull/42",
};

const pullEntry: EntryDraft = {
  kind: "pi.tool",
  model: [
    {
      role: "toolResult",
      toolCallId: "fixture-call",
      toolName: "workspace",
      content: [
        { type: "text", text: JSON.stringify({ result: { kind: "pull_request", ...pull } }) },
      ],
      isError: false,
      timestamp: 900,
    },
  ],
};

function input(content: UserMessage["content"], timestamp = 100): EntryDraft {
  return { kind: "pi.input", model: [{ role: "user", content, timestamp }] };
}

async function seed(entries: readonly EntryDraft[]) {
  return runInDurableObject(owner(), async (agent, state) => {
    const session = await agent["harness"].commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const ids = [];

      for (const entry of entries) ids.push((await tx.appendEntry(conversation.id, entry)).id);

      return { conversation: conversation.id, entries: ids, id: crypto.randomUUID() };
    }, BACKGROUND_CONTEXT);

    await state.storage.put({
      [`session:${session.id}`]: session.conversation,
      [sessionMetadataKey(session.conversation)]: { createdAt: 100 },
    });

    return session;
  });
}

type Session = Awaited<ReturnType<typeof seed>>;

type Summary = {
  tip: EntryId;
  redaction: string;
  title: string;
  titleEntryId?: EntryId | null;
  updatedAt: number;
  pullRequest?: typeof pull;
};

async function saved(session: Session) {
  const record = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<Summary>(summaryKey(session.conversation)),
  );

  if (!record) throw new Error("Expected a saved transcript summary");

  return record;
}

function append(session: Session, content: string, timestamp: number) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(
      (tx) => tx.appendEntry(session.conversation, input(content, timestamp)),
      BACKGROUND_CONTEXT,
    ),
  );
}

function useKey(key: string) {
  return runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["credentials"].put("opencode-go", { type: "api_key", key })),
  );
}

const secrets = {
  providerKey: "synthetic-fixture-provider-key",
  providerAccess: "synthetic-fixture-provider-access",
  providerRefresh: "synthetic-fixture-provider-refresh",
  mcpHeader: "synthetic-fixture-shared-prefix",
  mcpAccess: "synthetic-fixture-shared-prefix-mcp-access",
  mcpRefresh: "synthetic-fixture-mcp-refresh",
};

async function useAllSecrets() {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "credential:opencode-go": { type: "api_key", key: secrets.providerKey },
      "credential:openai": {
        type: "oauth",
        access: secrets.providerAccess,
        refresh: secrets.providerRefresh,
        expires: Date.now() + 86_400_000,
      },
      "mcp:servers": {
        fixture: {
          type: "http",
          id: "fixture-server",
          url: "https://mcp.example.test",
          headers: { "X-Fixture": secrets.mcpHeader },
        },
      },
      "mcp:auth:fixture": {
        serverId: "fixture-server",
        epoch: 0,
        serverUrl: "https://mcp.example.test",
        shared: {
          tokens: { accessToken: secrets.mcpAccess, refreshToken: secrets.mcpRefresh },
          updatedAt: new Date().toISOString(),
        },
      },
    }),
  );
  await cold();
}

async function list() {
  const response = await SELF.fetch(`${origin}/api/sessions?scope=all`, { headers });
  expect(response.status).toBe(200);

  return response.json<SavedSession[]>();
}

async function single(session: Session) {
  const response = await SELF.fetch(`${origin}/api/sessions/${session.id}/row`, { headers });
  expect(response.status).toBe(200);

  return response.json<SavedSession>();
}

function row(rows: SavedSession[], session: Session) {
  const found = rows.find(({ id }) => id === session.id);

  if (!found) throw new Error("Expected the fixture session to be served");

  return found;
}

const Work = Schema.Struct({
  summaryCacheHits: Schema.Number,
  summaryCacheMisses: Schema.Number,
  summaryEntriesRead: Schema.Number,
  summaryCacheMissesAbsent: Schema.Number,
  summaryCacheMissesTranscriptChanged: Schema.Number,
  summaryCacheMissesSecretsOnly: Schema.Number,
  summaryTitlesRebuilt: Schema.Number,
});

type Work = typeof Work.Type;

type Log = { mock: { calls: unknown[][] } };

function rowsFor(log: Log, event: string) {
  return log.mock.calls.flatMap(([name, fields]) => (name === event ? [fields] : []));
}

function workFor(log: Log, events = ["session_list_serve", "session_list_page"]) {
  return events.map((event) => {
    const rows = rowsFor(log, event);
    expect(rows).toHaveLength(1);

    return Schema.decodeUnknownSync(Work)(rows[0]);
  });
}

function expectWork(log: Log, expected: Partial<Work>, events?: string[]) {
  for (const work of workFor(log, events)) {
    const {
      summaryCacheMissesAbsent,
      summaryCacheMissesTranscriptChanged,
      summaryCacheMissesSecretsOnly,
    } = work;

    expect(work.summaryCacheMisses).toBe(
      summaryCacheMissesAbsent +
        summaryCacheMissesTranscriptChanged +
        summaryCacheMissesSecretsOnly,
    );
    expect(work).toMatchObject(expected);
  }
}

it.each(Object.entries(secrets))(
  "protects current %s values in lists, saved summaries and single-session rows",
  async (name, value) => {
    const fixtures = await Promise.all(
      [0, 16, 75, 84].map(async (offset) => {
        const before = "x".repeat(offset);
        const suffix = name === "mcpAccess" ? ` and ${secrets.mcpHeader}` : "";
        const plain = `${before}${value}${suffix} ${"x".repeat(80)} ${lineTail}`;

        const session = await seed([
          input(`${plain}\n${promptTail}`),
          input("Follow-up", 200),
          pullEntry,
        ]);

        return { session, plain, before };
      }),
    );

    const initial = await list();
    const cached = await Promise.all(fixtures.map(({ session }) => saved(session)));
    await useAllSecrets();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const rebuilt = await list();

    for (const [i, { session, plain, before }] of fixtures.entries()) {
      const prior = cached[i];
      expect(row(initial, session).title).toBe(plain.slice(0, 80));
      expect(row(initial, session)).toMatchObject({ pullRequest: pull, updatedAt: 200 });
      const current = await saved(session);
      const title = row(rebuilt, session).title;
      expect(row(rebuilt, session)).toMatchObject({ pullRequest: pull, updatedAt: 200 });
      const permitted = `${before}${mask}`.slice(0, 80);
      expect(title.startsWith(permitted)).toBe(true);
      expect(current).toMatchObject({
        title,
        tip: prior.tip,
        titleEntryId: session.entries[0],
        pullRequest: pull,
        updatedAt: 200,
      });
      expect(current.redaction).not.toBe(prior.redaction);
      expect(JSON.stringify(current)).not.toContain(promptTail);
      expect(JSON.stringify(current)).not.toContain(lineTail);

      for (const currentValue of Object.values(secrets)) {
        expect(title).not.toContain(currentValue);
        expect(JSON.stringify(current)).not.toContain(currentValue);
      }
    }

    expectWork(log, {
      summaryCacheMissesSecretsOnly: fixtures.length,
      summaryEntriesRead: fixtures.length,
      summaryTitlesRebuilt: fixtures.length,
    });
    await runInDurableObject(owner(), async (_, state) => {
      for (const [i, { session }] of fixtures.entries())
        await state.storage.put(summaryKey(session.conversation), cached[i]);
    });
    await cold();

    for (const { session } of fixtures) {
      log.mockClear();
      const reloaded = await single(session);
      expect(reloaded).toMatchObject({
        title: row(rebuilt, session).title,
        updatedAt: 200,
        pullRequest: pull,
      });
      expect((await saved(session)).title).toBe(reloaded.title);

      for (const currentValue of Object.values(secrets))
        expect(reloaded.title).not.toContain(currentValue);
      expectWork(
        log,
        { summaryCacheMissesSecretsOnly: 1, summaryEntriesRead: 1, summaryTitlesRebuilt: 1 },
        ["session_list_serve"],
      );
    }

    await runInDurableObject(owner(), (_, state) =>
      state.storage.delete(fixtures.map(({ session }) => summaryKey(session.conversation))),
    );
    await cold();
    log.mockClear();
    const full = await list();
    expectWork(log, { summaryCacheMissesAbsent: fixtures.length, summaryTitlesRebuilt: 0 });

    for (const { session } of fixtures)
      expect(row(rebuilt, session).title).toBe(row(full, session).title);
  },
  30_000,
);

it("matches fresh full reads across prompt forms and repeated credential changes", async () => {
  const first = "synthetic-fixture-round-one";
  const second = "synthetic-fixture-round-two";

  const cases = [
    { entries: [input(`Line one ${first}\nLine two ${second}`)], locator: 0 },
    { entries: [input("  \n\t"), input(`\n\n  ${first} café 🌿 ${second}\nOther`)], locator: 1 },
    {
      entries: [
        input([
          { type: "text", text: "   " },
          { type: "text", text: `${second} then ${first}` },
          { type: "text", text: promptTail },
        ]),
      ],
      locator: 0,
    },
    { entries: [input(`${"é🌿".repeat(23)} ${first} ${second} ${"z".repeat(600)}`)], locator: 0 },
    { entries: [input(" \t\n "), { kind: "pi.reset" }], locator: null },
  ];

  const sessions = await Promise.all(cases.map(({ entries }) => seed(entries)));
  await list();
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const fingerprints = [];
  const rotations = [];

  for (const key of [first, second, first]) {
    await useKey(key);
    await cold();
    log.mockClear();
    const rebuilt = await list();
    let reads = 0;

    for (const [i, session] of sessions.entries()) {
      const { locator } = cases[i];
      const summary = await saved(session);
      expect(summary.titleEntryId).toBe(locator === null ? null : session.entries[locator]);
      expect(row(rebuilt, session).title).not.toContain(key);
      expect(JSON.stringify(summary)).not.toContain(promptTail);

      if (locator !== null) reads++;
    }

    fingerprints.push((await saved(sessions[0])).redaction);
    expectWork(log, {
      summaryCacheMissesSecretsOnly: sessions.length,
      summaryEntriesRead: reads,
      summaryTitlesRebuilt: sessions.length,
    });
    rotations.push({ key, rebuilt });
  }

  for (const { key, rebuilt } of rotations) {
    await useKey(key);
    await runInDurableObject(owner(), (_, state) =>
      state.storage.delete(sessions.map(({ conversation }) => summaryKey(conversation))),
    );
    await cold();
    log.mockClear();
    const full = await list();
    expectWork(log, { summaryCacheMissesAbsent: sessions.length, summaryTitlesRebuilt: 0 });

    for (const session of sessions)
      expect(row(rebuilt, session).title).toBe(row(full, session).title);
  }

  expect(fingerprints[0]).not.toBe(fingerprints[1]);
  expect(fingerprints[2]).toBe(fingerprints[0]);
}, 30_000);

it.each(["older summary", "missing entry", "foreign entry", "unusable prompt"] as const)(
  "falls back once for %s, then rebuilds only the title on the next credential change",
  async (failure) => {
    const secret = "synthetic-fixture-first-rotation";

    const foreign = await seed([{ kind: "pi.reset" }, input("A different conversation's prompt")]);

    const session = await seed([
      input(`Before ${secret} after`),
      input("   "),
      input("Follow-up", 300),
    ]);

    if (failure === "missing entry") {
      await runInDurableObject(owner(), (_, state) => {
        state.storage.sql.exec("DELETE FROM entries WHERE id = ?", foreign.entries[0]);
      });
      await cold();
    }

    const initial = await list();
    const summary = await saved(session);
    const { titleEntryId: locator, ...older } = summary;
    expect(locator).toBe(session.entries[0]);

    const badLocators = {
      "missing entry": foreign.entries[0],
      "foreign entry": foreign.entries[1],
      "unusable prompt": session.entries[1],
    };

    const damaged =
      failure === "older summary" ? older : { ...summary, titleEntryId: badLocators[failure] };

    await runInDurableObject(owner(), (_, state) =>
      state.storage.put(summaryKey(session.conversation), damaged),
    );
    await cold();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(row(await list(), session)).toEqual(row(initial, session));
    expectWork(log, { summaryCacheHits: 2, summaryCacheMisses: 0, summaryEntriesRead: 0 });
    await useKey(secret);
    await cold();
    log.mockClear();
    expect(row(await list(), session).title).toBe(`Before ${mask} after`);
    expect((await saved(session)).titleEntryId).toBe(session.entries[0]);
    expectWork(log, {
      summaryCacheMissesSecretsOnly: 2,
      summaryEntriesRead: failure === "unusable prompt" ? 8 : 7,
      summaryTitlesRebuilt: 1,
    });

    await useKey(unused);
    await cold();
    log.mockClear();
    await list();
    expectWork(log, {
      summaryCacheMissesSecretsOnly: 2,
      summaryEntriesRead: 2,
      summaryTitlesRebuilt: 2,
    });
  },
);

it("keeps a locator-less title across a transcript-only append until credentials change", async () => {
  const secret = "synthetic-fixture-legacy-append";
  const session = await seed([input(`First prompt ${secret}`), input("Second prompt", 200)]);
  const initial = row(await list(), session);
  const { titleEntryId, ...older } = await saved(session);
  expect(titleEntryId).toBe(session.entries[0]);
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(summaryKey(session.conversation), older),
  );
  await append(session, "Third prompt", 300);
  await cold();
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  expect(row(await list(), session)).toMatchObject({ title: initial.title, updatedAt: 300 });
  expect(await saved(session)).not.toHaveProperty("titleEntryId");
  expectWork(log, {
    summaryCacheMissesTranscriptChanged: 1,
    summaryEntriesRead: 3,
    summaryTitlesRebuilt: 0,
  });

  await useKey(secret);
  await cold();
  log.mockClear();
  expect(row(await list(), session).title).toBe(`First prompt ${mask}`);
  expect((await saved(session)).titleEntryId).toBe(session.entries[0]);
  expectWork(log, {
    summaryCacheMissesSecretsOnly: 1,
    summaryEntriesRead: 6,
    summaryTitlesRebuilt: 0,
  });

  await useKey(unused);
  await cold();
  log.mockClear();
  await list();
  expectWork(log, {
    summaryCacheMissesSecretsOnly: 1,
    summaryEntriesRead: 1,
    summaryTitlesRebuilt: 1,
  });
});

it.each([false, true])(
  "checks the no-prompt marker after a new entry (credential change: %s)",
  async (rotate) => {
    const secret = "synthetic-fixture-new-prompt";
    const session = await seed([input("\n \t"), { kind: "pi.reset" }]);
    expect(row(await list(), session).title).toBe("Untitled session");
    expect((await saved(session)).titleEntryId).toBeNull();
    const newPrompt = await append(session, `First prompt ${secret}`, 300);

    if (rotate) await useKey(secret);
    await cold();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(row(await list(), session).title).toBe(`First prompt ${rotate ? mask : secret}`);
    expect((await saved(session)).titleEntryId).toBe(newPrompt.id);
    expectWork(log, {
      summaryCacheMissesTranscriptChanged: 1,
      summaryCacheMissesSecretsOnly: 0,
      summaryEntriesRead: 6,
      summaryTitlesRebuilt: 0,
    });
  },
);

it("distinguishes all miss reasons in both diagnostic rows without logging fixture data", async () => {
  const initialKey = "synthetic-fixture-diagnostics-initial";
  const rotated = "synthetic-fixture-diagnostics-rotated";
  const kept = await seed([input(`Keep ${rotated}`), input("Retained follow-up", 200)]);
  const changed = await seed([input(`Change ${rotated}`), input("Changed follow-up", 200)]);
  await useKey(initialKey);
  await list();
  const previous = (await saved(kept)).redaction;

  await append(changed, "Third prompt", 300);
  await cold();
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  await list();
  expectWork(log, {
    summaryCacheHits: 1,
    summaryCacheMissesAbsent: 0,
    summaryCacheMissesTranscriptChanged: 1,
    summaryCacheMissesSecretsOnly: 0,
    summaryEntriesRead: 3,
    summaryTitlesRebuilt: 0,
  });

  await append(changed, "Fourth prompt", 400);
  const absent = await seed([input(`New ${rotated}`), input("New follow-up", 200)]);
  await useKey(rotated);
  await cold();
  log.mockClear();
  const rebuilt = await list();
  const current = (await saved(kept)).redaction;
  expect(current).not.toBe(previous);
  expect(row(rebuilt, kept).title).toBe(`Keep ${mask}`);
  expect(row(rebuilt, changed).title).toBe(`Change ${mask}`);
  expect(row(rebuilt, absent).title).toBe(`New ${mask}`);
  expectWork(log, {
    summaryCacheHits: 0,
    summaryCacheMissesAbsent: 1,
    summaryCacheMissesTranscriptChanged: 1,
    summaryCacheMissesSecretsOnly: 1,
    summaryEntriesRead: 13,
    summaryTitlesRebuilt: 1,
  });

  for (const event of ["session_list_serve", "session_list_page"]) {
    const serialized = JSON.stringify(rowsFor(log, event));

    for (const canary of [initialKey, rotated, previous, current, kept.id, changed.id, absent.id])
      expect(serialized).not.toContain(canary);

    for (const { conversation } of [kept, changed, absent])
      expect(serialized).not.toContain(JSON.stringify(String(conversation)));
  }
});
