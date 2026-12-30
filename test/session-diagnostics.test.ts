import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  abortAllDurableObjects,
  evictDurableObject,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { sessionMetadataKey } from "../src/model-defaults";
import type { SavedSession } from "../src/session-contracts";
import { signInBrowser } from "./session";
import { sessionObjectNameOf } from "./session-id";

const origin = "https://worker";
const ownerName = "owner";
const owner = () => env.AGENT.getByName(ownerName);
const ownerId = 4_861_357_209;
const token = "diagnostics-fixture-renewal-token";
const trustMs = 60_000;

const fixtures = [
  {
    id: "diagnostics-fixture-alpha",
    title: "Diagnostic canary title alpha",
    prompt: "Prompt canary: café 🌿",
    archived: false,
  },
  {
    id: "diagnostics-fixture-beta",
    title: "Diagnostic canary title beta",
    prompt: "Prompt canary: second",
    archived: false,
  },
  {
    id: "diagnostics-fixture-gamma",
    title: "Diagnostic canary title gamma",
    prompt: "Prompt canary: third",
    archived: true,
  },
];

let cookie: string;
let sid: string;
let testSetting: string | undefined;

async function production() {
  return runInDurableObject(owner(), (agent) => {
    const previous = agent["env"].DOLLY_TEST;
    agent["env"].DOLLY_TEST = "0";

    return previous;
  });
}

beforeEach(async () => {
  ({ cookie, sid } = await signInBrowser(token, {}, ownerId));
  testSetting = await production();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runInDurableObject(owner(), (agent) => {
    agent["env"].DOLLY_TEST = testSetting;
  });
});

async function seed() {
  return runInDurableObject(owner(), async (agent, state) => {
    const harness = agent["harness"];

    const sessions = await harness.commit(async (tx) => {
      const created = [];

      for (const [i, fixture] of fixtures.entries()) {
        const session = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await tx.appendEntry(session.id, {
          kind: "pi.input",
          model: [{ role: "user", content: fixture.prompt, timestamp: 100 + i }],
        });
        created.push({ ...fixture, conversation: session.id });
      }

      return created;
    }, BACKGROUND_CONTEXT);

    for (const session of sessions) {
      await state.storage.put(`session:${session.id}`, session.conversation);
      await state.storage.put(sessionMetadataKey(session.conversation), {
        title: session.title,
        archived: session.archived,
      });
    }

    return sessions;
  });
}

function list(scope: string, tag?: string) {
  return SELF.fetch(`${origin}/api/sessions?scope=${scope}`, {
    headers: { Cookie: cookie, ...(tag !== undefined && { "If-None-Match": tag }) },
  });
}

const counters = [
  "sessionsEnumerated",
  "rowsBuilt",
  "summaryCacheHits",
  "summaryCacheMisses",
  "summaryCacheMissesAbsent",
  "summaryCacheMissesTranscriptChanged",
  "summaryCacheMissesSecretsOnly",
  "summaryTitlesRebuilt",
  "summaryEntriesRead",
  "storedRowsSelected",
] as const;

const commonKeys = ["bootId", "role", "instanceAgeMs", "initGateIoMs", "handlerEntryAtMs"];

const listKeys = [
  "event",
  "scope",
  "path",
  "reason",
  "rows",
  "dirty",
  "baseline",
  "baselineAgeMs",
  ...counters,
  ...commonKeys,
];

type ClockBounds = { start: number; end: number };

type LogCalls = { mock: { calls: unknown[][] } };

const Diagnostic = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null, Schema.Undefined]),
);

type Diagnostic = typeof Diagnostic.Type;

function eventRows(log: LogCalls, event: string) {
  const decode = Schema.decodeUnknownSync(Diagnostic);

  return log.mock.calls.flatMap(([message, row]) => (message === event ? [decode(row)] : []));
}

function nonnegative(value: Diagnostic[string]) {
  const number = Schema.decodeUnknownSync(Schema.Finite)(value);
  expect(number).toBeGreaterThanOrEqual(0);

  return number;
}

function expectPrivate(row: Diagnostic, conversationIds: string[]) {
  const json = JSON.stringify(row);
  const markers = fixtures.flatMap(({ id, title, prompt }) => [id, title, prompt]);

  for (const marker of [...markers, token, sid]) expect(json).not.toContain(marker);

  for (const id of conversationIds) {
    expect(json).not.toContain(JSON.stringify(id));

    if (id.length >= 12) expect(json).not.toContain(id);
  }
}

function instance(row: Diagnostic, bounds: ClockBounds, ids: string[]) {
  const { bootId, instanceAgeMs, initGateIoMs, handlerEntryAtMs } = row;
  expect(bootId).toEqual(expect.any(String));
  expect(bootId).not.toBe("");

  for (const id of [
    ownerName,
    String(ownerId),
    owner().id.toString(),
    ...fixtures.map(({ id }) => id),
    ...ids,
  ]) {
    expect(bootId).not.toBe(id);

    if (id.length >= 10 || id === ownerName) expect(bootId).not.toContain(id);
  }

  nonnegative(instanceAgeMs);
  nonnegative(initGateIoMs);
  nonnegative(handlerEntryAtMs);
  expect(handlerEntryAtMs).toBeGreaterThanOrEqual(bounds.start);
  expect(handlerEntryAtMs).toBeLessThanOrEqual(bounds.end);
  expect(row.role).toBe("owner");
  expectPrivate(row, ids);
}

function expectListFields(row: Diagnostic, event: string, bounds: ClockBounds, ids: string[]) {
  const previous =
    event === "session_list_serve"
      ? ["single", "ready", "ms"]
      : ["buildMs", "encodeMs", "proofMs", "totalMs", "notModified"];

  expect(Object.keys(row).sort()).toEqual([...listKeys, ...previous].sort());
  expect(row.event).toBe(event);

  for (const key of counters) {
    nonnegative(row[key]);
    expect(Number.isInteger(row[key])).toBe(true);
  }

  expect(row.summaryCacheMisses).toBe(
    nonnegative(row.summaryCacheMissesAbsent) +
      nonnegative(row.summaryCacheMissesTranscriptChanged) +
      nonnegative(row.summaryCacheMissesSecretsOnly),
  );

  instance(row, bounds, ids);
}

async function listPage(log: LogCalls, scope: string, tag?: string) {
  const offset = log.mock.calls.length;
  const start = Date.now();
  const response = await list(scope, tag);
  const end = Date.now();

  return {
    response,
    bounds: { start, end },
    log: { mock: { calls: log.mock.calls.slice(offset) } },
  };
}

type Page = Awaited<ReturnType<typeof listPage>>;

type ExpectedList = {
  baseline: "no_baseline" | "within_limit" | "older_than_limit";
  reason: "authoritative" | "not_ready" | undefined;
  scope: string;
  rows: number;
  ready: boolean;
  notModified: boolean;
};

function pageRows(page: Page, ids: string[], expected: ExpectedList) {
  const { ready, notModified, ...shared } = expected;
  const path = expected.reason === undefined ? "stored" : "live_fallback";
  const serve = eventRows(page.log, "session_list_serve");
  const pages = eventRows(page.log, "session_list_page");
  expect(serve).toHaveLength(1);
  expect(pages).toHaveLength(1);

  const rows = [...serve, ...pages];

  for (const [i, row] of rows.entries()) {
    expect(row).toMatchObject({
      ...shared,
      path,
      dirty: 0,
      ...(i === 0 ? { ready, single: false } : { notModified }),
    });
    expectListFields(row, i === 0 ? "session_list_serve" : "session_list_page", page.bounds, ids);

    if (expected.baseline === "no_baseline") expect(row.baselineAgeMs).toBeNull();
    else {
      nonnegative(row.baselineAgeMs);

      if (expected.baseline === "within_limit") expect(row.baselineAgeMs).toBeLessThan(trustMs);
      else expect(row.baselineAgeMs).toBeGreaterThanOrEqual(trustMs);
    }

    if (path === "stored") {
      expect(row.rowsBuilt).toBe(0);
      expect(row.storedRowsSelected).toBe(expected.rows);
    } else {
      expect(row.rowsBuilt).toBe(expected.rows);
      expect(row.sessionsEnumerated).toBeGreaterThanOrEqual(expected.rows);
      expect(row.storedRowsSelected).toBe(0);
    }
  }

  expect(serve[0]?.bootId).toBe(pages[0]?.bootId);

  return rows;
}

function expectHeaders(response: Response, scope: string, tag?: string) {
  const actual = response.headers.get("ETag");
  expect(actual).toMatch(new RegExp(`^"\\d+:${scope}"$`));

  if (tag !== undefined) expect(actual).toBe(tag);
  expect(JSON.parse(response.headers.get("X-Dolly-Counts") ?? "null")).toEqual({
    active: 2,
    archived: 1,
    reviews: 0,
    all: 3,
  });
  expect(response.headers.get("X-Dolly-Pinned")).toBe("0");

  if (actual === null) throw new Error("Missing ETag");

  return actual;
}

function expectedRows(archived: boolean) {
  return fixtures
    .flatMap((fixture) =>
      archived || !fixture.archived
        ? [{ id: fixture.id, title: fixture.title, archived: fixture.archived }]
        : [],
    )
    .reverse();
}

it("keeps list responses stable across cold, stored, stale and restarted instances", async () => {
  const sessions = await seed();
  const ids = sessions.map(({ conversation }) => String(conversation));
  expect((await list("all")).status).toBe(200);
  expect((await list("active")).status).toBe(200);
  await runInDurableObject(owner(), async (_, state) => {
    for (const id of ids) await state.storage.delete(`session-transcript-summary:${id}`);
  });
  await abortAllDurableObjects();
  await production();

  const scope = "active";
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const cold = await listPage(log, scope);
  expect(cold.response.status).toBe(200);
  const tag = expectHeaders(cold.response, scope);
  const body = await cold.response.text();
  const rows: SavedSession[] = JSON.parse(body);
  expect(rows.map(({ id, title, archived }) => ({ id, title, archived }))).toEqual(
    expectedRows(false),
  );

  const time = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(time + 1_000);
  const stored = await listPage(log, scope);
  expect(stored.response.status).toBe(200);
  expectHeaders(stored.response, scope, tag);
  expect(await stored.response.text()).toBe(body);

  const unchanged = await list(scope, tag);
  expect(unchanged.status).toBe(304);
  expectHeaders(unchanged, scope, tag);
  expect(await unchanged.text()).toBe("");

  clock.mockReturnValue(time + trustMs + 1_000);
  const stale = await listPage(log, scope);
  expect(stale.response.status).toBe(200);
  expectHeaders(stale.response, scope, tag);
  expect(await stale.response.text()).toBe(body);

  await abortAllDurableObjects();
  await production();
  const restarted = await listPage(log, scope, tag);
  expect(restarted.response.status).toBe(304);
  expectHeaders(restarted.response, scope, tag);
  expect(await restarted.response.text()).toBe("");

  const defaults = { scope, ready: true, rows: rows.length, notModified: false };

  const coldRows = pageRows(cold, ids, {
    ...defaults,
    baseline: "no_baseline",
    reason: "authoritative",
  });

  const storedRows = pageRows(stored, ids, {
    ...defaults,
    baseline: "within_limit",
    reason: undefined,
  });

  const staleRows = pageRows(stale, ids, {
    ...defaults,
    baseline: "older_than_limit",
    reason: "authoritative",
  });

  const restartedRows = pageRows(restarted, ids, {
    ...defaults,
    baseline: "no_baseline",
    reason: "authoritative",
    notModified: true,
  });

  for (const [i, first] of coldRows.entries()) {
    const warm = staleRows[i];
    expect(first.sessionsEnumerated).toBeGreaterThanOrEqual(fixtures.length);
    expect(first.summaryCacheMisses).toBeGreaterThan(0);
    expect(first.summaryCacheMissesAbsent).toBe(first.summaryCacheMisses);
    expect(first.summaryTitlesRebuilt).toBe(0);
    expect(warm?.summaryCacheHits).toBeGreaterThan(0);
    expect(warm?.summaryCacheMisses).toBeLessThanOrEqual(nonnegative(first.summaryCacheMisses));
    expect(warm?.summaryEntriesRead).toBeLessThan(nonnegative(first.summaryEntriesRead));
    expect(storedRows[i]?.bootId).toBe(first.bootId);
    expect(warm?.bootId).toBe(first.bootId);
    expect(storedRows[i]?.instanceAgeMs).toBeGreaterThanOrEqual(nonnegative(first.instanceAgeMs));
    expect(warm?.instanceAgeMs).toBeGreaterThanOrEqual(nonnegative(storedRows[i]?.instanceAgeMs));
    expect(restartedRows[i]?.bootId).not.toBe(first.bootId);
    expect(restartedRows[i]?.instanceAgeMs).toBeLessThan(5_000);
  }
});

it("reports an index-not-ready list without changing its rows or readiness reason", async () => {
  const sessions = await seed();
  const ids = sessions.map(({ conversation }) => String(conversation));
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const scope = "all";
  const first = await listPage(log, scope);
  expect(first.response.status).toBe(200);
  expectHeaders(first.response, scope);
  const rows = await first.response.json<SavedSession[]>();
  expect(rows.map(({ id, title, archived }) => ({ id, title, archived }))).toEqual(
    expectedRows(true),
  );
  pageRows(first, ids, {
    baseline: "no_baseline",
    reason: "not_ready",
    scope,
    rows: rows.length,
    ready: false,
    notModified: false,
  });
});

it("shares an instance marker between the owner list and its rows-read meter", async () => {
  const listLog = vi.spyOn(console, "info").mockImplementation(() => {});
  const meterLog = vi.spyOn(console, "log").mockImplementation(() => {});
  expect((await list("all")).status).toBe(200);
  await runInDurableObject(owner(), (agent) => agent["rows"].flush());

  const serve = eventRows(listLog, "session_list_serve");
  const page = eventRows(listLog, "session_list_page");
  expect(serve).toHaveLength(1);
  expect(page).toHaveLength(1);

  const meterRows = meterLog.mock.calls.flatMap(([line]) =>
    Predicate.isString(line) && line.startsWith('{"event":"rows_read",') ? [JSON.parse(line)] : [],
  );

  expect(meterRows).toHaveLength(1);

  const meter = Schema.decodeUnknownSync(
    Schema.Struct({
      bootId: Schema.String,
      instanceAgeMs: Schema.Finite,
      initGateIoMs: Schema.NullOr(Schema.Finite),
      role: Schema.Literal("owner"),
    }),
  )(meterRows[0]);

  expect(meter.bootId).not.toBe("");
  expect(meter.bootId).toBe(serve[0]?.bootId);
  expect(meter.bootId).toBe(page[0]?.bootId);
  expect(meter.instanceAgeMs).toBeGreaterThanOrEqual(0);

  if (meter.initGateIoMs !== null) expect(meter.initGateIoMs).toBeGreaterThanOrEqual(0);
});

it("does not check a page baseline for a single-session row lookup", async () => {
  const sessions = await seed();
  const active = sessions[0];

  if (active === undefined) throw new Error("Missing row fixture");

  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const start = Date.now();

  const response = await SELF.fetch(`${origin}/api/sessions/${active.id}/row`, {
    headers: { Cookie: cookie },
  });

  const end = Date.now();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: active.id, title: active.title });
  const rows = eventRows(log, "session_list_serve");
  expect(rows).toHaveLength(1);
  expect(eventRows(log, "session_list_page")).toEqual([]);

  for (const row of rows) {
    expect(row).toMatchObject({
      single: true,
      rows: 1,
      baseline: "not_checked",
      baselineAgeMs: null,
    });
    expectListFields(
      row,
      "session_list_serve",
      { start, end },
      sessions.map(({ conversation }) => String(conversation)),
    );
  }
});

async function open(path: string) {
  const start = Date.now();

  const response = await SELF.fetch(path, {
    headers: { Cookie: cookie, Upgrade: "websocket", Origin: origin },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket;

  if (socket === null) throw new Error("No client socket on a successful upgrade");

  const frames: string[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(String(event.data));
  });
  socket.accept();

  return { socket, frames, start };
}

it("logs one first frame per stream open, after send, with UTF-8 byte counts", async () => {
  const sessions = await seed();
  const active = sessions[0];

  if (active === undefined) throw new Error("Missing stream fixture");

  const ids = sessions.map(({ conversation }) => String(conversation));
  const path = `${origin}/api/sessions/${active.id}/events`;
  const firstSends = new Map<WebSocket, string>();
  const send = WebSocket.prototype.send;
  vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
    send.call(this, data);

    if (Predicate.isString(data) && !firstSends.has(this)) firstSends.set(this, data);
  });
  const handoffs: ReadonlyMap<WebSocket, string>[] = [];

  const log = vi.spyOn(console, "info").mockImplementation((message) => {
    if (message === "session_stream_first_frame") handoffs.push(new Map(firstSends));
  });

  async function serverSocket(previous?: WebSocket) {
    let server: WebSocket | undefined;
    await runInDurableObject(owner(), (_, state) => {
      const sockets = state.getWebSockets(`sid:${sid}`);
      expect(sockets).toHaveLength(previous === undefined ? 1 : 2);
      server = sockets.find((socket) => socket !== previous);
    });

    if (server === undefined) throw new Error("Missing server socket for the upgrade");

    return server;
  }

  const first = await open(path);

  try {
    await expect.poll(() => first.frames.length).toBeGreaterThanOrEqual(1);
    const firstServer = await serverSocket();
    const firstRows = eventRows(log, "session_stream_first_frame");
    const update = "Diagnostic stream update between opens";
    await runInDurableObject(owner(), async (agent) => {
      await agent["harness"].commit(async (tx) => {
        await tx.appendEntry(active.conversation, {
          kind: "pi.input",
          model: [{ role: "user", content: update, timestamp: 200 }],
        });
      }, BACKGROUND_CONTEXT);
    });
    await expect
      .poll(() => first.frames.slice(1).some((frame) => frame.includes(update)))
      .toBe(true);
    expect(eventRows(log, "session_stream_first_frame")).toEqual(firstRows);

    const second = await open(path);

    try {
      await expect.poll(() => second.frames.length).toBeGreaterThanOrEqual(1);
      const secondServer = await serverSocket(firstServer);
      const secondRows = eventRows(log, "session_stream_first_frame");

      const received = [
        { ...first, server: firstServer },
        { ...second, server: secondServer },
      ];

      const boundsEnd = Date.now();

      await evictDurableObject(owner());
      const firstBeforeResume = first.frames.length;
      const secondBeforeResume = second.frames.length;
      await runInDurableObject(owner(), () => {});
      await expect.poll(() => first.frames.length).toBeGreaterThan(firstBeforeResume);
      await expect.poll(() => second.frames.length).toBeGreaterThan(secondBeforeResume);
      expect(eventRows(log, "session_stream_first_frame")).toEqual(secondRows);

      expect(firstRows).toHaveLength(1);
      expect(secondRows).toHaveLength(2);
      expect(secondRows[0]).toEqual(firstRows[0]);
      expect(secondRows[0]?.bootId).toBe(secondRows[1]?.bootId);

      for (const [i, row] of secondRows.entries()) {
        const socket = received[i];
        const frame = socket?.frames[0];

        if (socket === undefined || frame === undefined) throw new Error("Missing first snapshot");

        const snapshot = Schema.decodeUnknownSync(
          Schema.Struct({ entries: Schema.Array(Schema.Unknown) }),
        )(JSON.parse(frame));

        const entries = snapshot.entries.length;
        expect(entries).toBeGreaterThan(0);
        expect(frame).toContain(active.prompt);
        const bytes = new TextEncoder().encode(frame).byteLength;
        expect(bytes).toBeGreaterThan(frame.length);
        expect(handoffs[i]?.get(socket.server)).toBe(frame);
        expect(row).toMatchObject({ entries, bytes, existingStreamView: i > 0 });

        for (const key of ["upgradeToFirstFrameIoMs", "upgradeSignInIoMs", "frameSignInIoMs"])
          nonnegative(row[key]);
        instance(row, { start: socket.start, end: boundsEnd }, ids);
      }
    } finally {
      second.socket.close();
    }
  } finally {
    first.socket.close();
  }
});

it("reports the session role when a stream opens on its own object", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: `eyJhbGciOiJub25lIn0.${btoa(
        JSON.stringify({
          "https://api.openai.com/auth": { chatgpt_account_id: "diagnostics-fixture-account" },
          exp: 9_999_999_999,
        }),
      )}.signature`,
      refresh: "diagnostics-fixture-refresh",
      expires: Date.now() + 86_400_000,
    }),
  );
  await owner().setSessionObjects(false, undefined, { web: true });

  const created = await owner().createWebSession({
    model: "gpt-6-luna",
    requestId: crypto.randomUUID(),
  });

  if ("error" in created) throw new Error("Could not create the dedicated stream fixture");

  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const { socket, frames } = await open(`${origin}/api/sessions/${created.publicId}/events`);

  try {
    await expect.poll(() => frames.length).toBeGreaterThanOrEqual(1);
    expect(eventRows(log, "session_stream_first_frame")).toEqual([
      expect.objectContaining({
        role: "session",
        existingStreamView: false,
        bootId: expect.any(String),
      }),
    ]);
    const row = eventRows(log, "session_stream_first_frame")[0];
    expect(row?.bootId).not.toContain(created.publicId);
    expect(row?.bootId).not.toContain(sessionObjectNameOf(created.publicId));
  } finally {
    socket.close();
  }
});

it("does not log a first frame for a rejected session upgrade", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});

  const response = await SELF.fetch(`${origin}/api/sessions/diagnostics-missing-session/events`, {
    headers: { Cookie: cookie, Upgrade: "websocket", Origin: origin },
  });

  expect(response.status).toBe(404);
  expect(response.webSocket).toBeNull();
  expect(eventRows(log, "session_stream_first_frame")).toEqual([]);
});
