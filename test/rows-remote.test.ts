import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  HOUR_KEY_PREFIX,
  RowsMeter,
  reportTotals,
  type RowsAllReport,
  type RowsReport,
  type RowsTotals,
} from "../src/rows-meter";
import { resetSessionHomesForTests } from "../src/session-home";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { sessionObjectNameOf } from "./session-id";
import { remoteFactsKey, remoteParentKey, type SessionFacts } from "../src/session-facts";
import { headers, signIn } from "./session";

/**
 * The two debug routes that make the session-object programme measurable: one session object's own
 * report (`GET /api/debug/rows/:id`) and the sum of `owner` and its session objects
 * (`GET /api/debug/rows/all`), including the non-SQL calls a session object costs `owner`.
 *
 * Real Durable Objects and real storage throughout: a real `owner` records real homes, session
 * objects run real statements through their own meter, and the Worker routes a real request to
 * them. Only the container is unexercised: no test here runs a shell command or a git operation.
 */

const owner = () => env.AGENT.getByName("owner");

const sessionObject = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** Record a home for `publicId`, as `owner`'s spawn does, and turn the gate's flag on. */
async function recordHome(publicId: string, parent = "90001") {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [`home:${publicId}`]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

/** The facts a session object pushes: enough for `owner` to order it in `rows/all`. */
function factsFor(publicId: string, updatedAt = Date.now()): SessionFacts {
  return {
    publicId,
    seq: 1,
    row: {
      id: publicId,
      model: "gpt-6-sol",
      title: "A worker in its own object",
      repository: "",
      updatedAt,
    },
    running: false,
    at: updatedAt,
  };
}

/**
 * Run `statements` inserts in an object's own storage through its meter, then flush: what a session
 * object's report is expected to show, counted by the same meter `owner` uses.
 */
async function countStatements(publicId: string, statements: number) {
  await runInDurableObject(sessionObject(publicId), async (agent) => {
    const meter = agent["rows"];

    meter.sql.exec("CREATE TABLE IF NOT EXISTS probe_rows (x INTEGER)");

    for (let x = 0; x < statements; x++) meter.sql.exec("INSERT INTO probe_rows (x) VALUES (?)", x);

    meter.sql.exec("SELECT x FROM probe_rows").toArray();

    await meter.flush();
  });
}

/**
 * One session's entry in `rows/all`, checked to have answered.
 */
function sessionTotals(report: RowsAllReport, id: string): RowsTotals {
  const entry = report.sessions.find((session) => session.id === id);

  if (entry === undefined || "error" in entry) throw new Error(`${id} did not answer`);

  return entry.totals;
}

/** Store ~200 KiB of text in an object's own storage: enough to move its file's size. */
async function writeBigRows(stub: ReturnType<typeof owner>) {
  await runInDurableObject(stub, async (agent) => {
    const meter = agent["rows"];

    meter.sql.exec("CREATE TABLE IF NOT EXISTS meter_size (x TEXT)");
    meter.sql.exec("INSERT INTO meter_size (x) VALUES (?)", "x".repeat(200_000));
    await meter.flush();
  });
}

/** The calls counted over a report's hours, added up the way the route's grand total does. */
const callsOf = (report: RowsReport) => reportTotals(report).calls;

beforeEach(async () => {
  await reset();
  // The gate's caches live for an isolate: each test starts from a cold one, as a fresh Worker does.
  resetSessionHomesForTests();
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
  resetSessionHomesForTests();
});

it("serves one session object's own rows, owner-only, and 404s an id with no home", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);
  await countStatements(publicId, 3);
  await signIn();

  const path = (id: string, hours = 1) => `https://worker/api/debug/rows/${id}?hours=${hours}`;

  // Owner-only, as every `/api/*` route is, and the same window `GET /api/debug/rows` accepts.
  expect((await SELF.fetch(path(publicId))).status).toBe(401);
  expect((await SELF.fetch(path(publicId, 0), { headers })).status).toBe(400);
  expect((await SELF.fetch(path(publicId, 49), { headers })).status).toBe(400);

  // An id with no recorded home names no session object: never `owner`'s own report.
  const unknown = await SELF.fetch(path(crypto.randomUUID()), { headers });

  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual({ error: "Session not found" });

  const response = await SELF.fetch(path(publicId), { headers });

  expect(response.status).toBe(200);

  const report = await response.json<RowsReport>();
  const hour = report.hours.at(-1);
  const probe = hour?.keys.find((key) => key.statement === "select probe_rows");

  expect(report.since).toBeTypeOf("string");
  expect(report.now).toBeTypeOf("string");

  // The session object's own counters, as its meter counted them in that object.
  expect(probe).toMatchObject({ statements: 1, rowsRead: 3 });
  expect(hour?.keys.some((key) => key.statement === "insert probe_rows")).toBe(true);
});

it("reports each object's SQLite database size, growing with what the object stores", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);
  await signIn();

  // The platform's own figure for an object, read straight from its storage: what the field must be.
  const stored = (stub: DurableObjectStub) =>
    runInDurableObject(stub, (_, state) => state.storage.sql.databaseSize);

  const read = async <T>(path: string) => {
    const response = await SELF.fetch(`https://worker${path}`, { headers });

    expect(response.status).toBe(200);

    return response.json<T>();
  };

  const ownerBefore = await read<RowsReport>("/api/debug/rows?hours=1");

  expect(Number.isInteger(ownerBefore.databaseSize)).toBe(true);
  expect(ownerBefore.databaseSize).toBeGreaterThan(0);
  // Bytes, and the same number the platform reports: no estimate and no probe.
  expect(ownerBefore.databaseSize).toBe(await stored(owner()));

  // A session object reports the size of its own database, and `rows/all` carries every one.
  const sessionBefore = await read<RowsReport>(`/api/debug/rows/${publicId}?hours=1`);

  expect(Number.isInteger(sessionBefore.databaseSize)).toBe(true);
  expect(sessionBefore.databaseSize).toBeGreaterThan(0);
  expect(sessionBefore.databaseSize).toBe(await stored(sessionObject(publicId)));

  const all = await read<RowsAllReport>("/api/debug/rows/all?hours=1");

  expect(all.owner.databaseSize).toBe(ownerBefore.databaseSize);
  expect(all.sessions.find((session) => session.id === publicId)).toMatchObject({
    databaseSize: sessionBefore.databaseSize,
  });

  // Rows an object stores make its file bigger: the route follows the size, it does not cache it.
  await writeBigRows(owner());
  await writeBigRows(sessionObject(publicId));

  const ownerAfter = await read<RowsReport>("/api/debug/rows?hours=1");
  const sessionAfter = await read<RowsReport>(`/api/debug/rows/${publicId}?hours=1`);

  expect(ownerAfter.databaseSize).toBe(await stored(owner()));
  expect(ownerAfter.databaseSize).toBeGreaterThan(ownerBefore.databaseSize);
  expect(sessionAfter.databaseSize).toBeGreaterThan(sessionBefore.databaseSize);
});

it("answers every rows route with no SQL statement on the objects it reads", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);

  // Spies on the real handles: a statement from any path — the meter's, the report's, or one that
  // bypassed the wrapped handle — is visible here, so a size that cost a query would show up.
  const ownerExec = await runInDurableObject(owner(), (_, state) =>
    vi.spyOn(state.storage.sql, "exec"),
  );

  const sessionExec = await runInDurableObject(sessionObject(publicId), (_, state) =>
    vi.spyOn(state.storage.sql, "exec"),
  );

  try {
    await signIn();

    for (const path of [
      "/api/debug/rows?hours=1",
      `/api/debug/rows/${publicId}?hours=1`,
      "/api/debug/rows/all?hours=1",
    ]) {
      const response = await SELF.fetch(`https://worker${path}`, { headers });

      expect(response.status).toBe(200);

      const body = await response.json<RowsAllReport | RowsReport>();

      // Each answer carries a real size, so the negative below is about a figure the route returned.
      expect("owner" in body ? body.owner.databaseSize : body.databaseSize).toBeGreaterThan(0);
    }

    // Reading them ran no statement at all: the size is one property read on each object.
    expect(ownerExec).not.toHaveBeenCalled();
    expect(sessionExec).not.toHaveBeenCalled();

    // The spies do see statements through these handles, so neither negative is vacuous.
    await writeBigRows(owner());
    await writeBigRows(sessionObject(publicId));

    expect(ownerExec.mock.calls.length).toBeGreaterThan(0);
    expect(sessionExec.mock.calls.length).toBeGreaterThan(0);
  } finally {
    ownerExec.mockRestore();
    sessionExec.mockRestore();
  }
});

it("refuses to read a home that does not name the session's own object", async () => {
  const publicId = crypto.randomUUID();

  // A record naming another object (or `owner`) would answer about a different conversation.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({ [`home:${publicId}`]: "owner", "homes:any": true }),
  );
  await signIn();

  const response = await SELF.fetch(`https://worker/api/debug/rows/${publicId}?hours=1`, {
    headers,
  });

  expect(response.status).toBe(404);
});

it("404s a 16-character id no spawn recorded, instead of reporting an empty object's meter", async () => {
  // Routing answers a 16-character id from its shape alone, so a guessed one would reach the
  // object `session-<id>`; every object can report a row meter, and an unrecorded id must keep
  // answering not-found as it did before the shape was routed directly.
  const guessed = mintObjectSessionId();

  await signIn();

  const response = await SELF.fetch(`https://worker/api/debug/rows/${guessed}?hours=1`, {
    headers,
  });

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Session not found" });

  // The same id, recorded the way a spawn records one, is a session the route reports.
  await recordHome(guessed);

  expect(
    (await SELF.fetch(`https://worker/api/debug/rows/${guessed}?hours=1`, { headers })).status,
  ).toBe(200);
});

it("totals owner and its session objects, newest first, with each failure listed", async () => {
  const older = crypto.randomUUID();
  const newer = crypto.randomUUID();
  const failed = crypto.randomUUID();

  for (const id of [older, newer, failed]) await recordHome(id);

  // Pushed facts give `owner` each session's recency: `newer` was touched last.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [remoteFactsKey(older)]: factsFor(older, 1),
      [remoteFactsKey(newer)]: factsFor(newer, 2),
    }),
  );

  await countStatements(older, 2);
  await countStatements(newer, 5);

  // `owner`'s own counters, so the grand total is provably the sum of the parts.
  await runInDurableObject(owner(), async (agent) => {
    const meter = agent["rows"];

    meter.sql.exec("CREATE TABLE meter_owner (x INTEGER)");
    meter.sql.exec("INSERT INTO meter_owner (x) VALUES (1), (2), (3)");
    meter.sql.exec("SELECT x FROM meter_owner").toArray();
    await meter.flush();
  });

  // One object that cannot answer is listed, never thrown as a 502 for the whole report. The
  // failure is the aggregation's own catch, driven here because a real session object answers.
  await runInDurableObject(owner(), async (agent) => {
    const answer = agent["sessionRows"].bind(agent);

    agent["sessionRows"] = async (id: PublicSessionId, hours: number, at: number) =>
      id === failed ? { id, error: "the object did not answer" } : answer(id, hours, at);
  });

  await signIn();

  const response = await SELF.fetch("https://worker/api/debug/rows/all?hours=1", { headers });

  expect(response.status).toBe(200);

  const report = await response.json<RowsAllReport>();

  expect(report.hours).toBe(1);
  expect(report.truncated).toBe(false);

  // `owner`'s own report is exactly what `GET /api/debug/rows` answers.
  expect(
    report.owner.hours.at(-1)?.keys.some((key) => key.statement === "select meter_owner"),
  ).toBe(true);

  // Newest first, from the facts each object pushed; the object that failed is listed last.
  expect(report.sessions.map((session) => session.id)).toEqual([newer, older, failed]);
  expect(report.sessions.at(-1)).toEqual({ id: failed, error: "the object did not answer" });

  // Each session's totals are its own object's meter: its own rows, no one else's.
  const countedOlder = sessionTotals(report, older);
  const countedNewer = sessionTotals(report, newer);

  expect(countedOlder.rowsRead).toBeGreaterThanOrEqual(2);
  expect(countedNewer.rowsRead).toBeGreaterThanOrEqual(5);
  expect(countedNewer.rowsRead).toBeGreaterThan(countedOlder.rowsRead);

  // The grand total is `owner` plus every session that answered, and nothing else.
  const own = reportTotals(report.owner);

  expect(report.total.rowsRead).toBe(own.rowsRead + countedOlder.rowsRead + countedNewer.rowsRead);
  expect(report.total.statements).toBe(
    own.statements + countedOlder.statements + countedNewer.statements,
  );
  expect(report.total.rowsWritten).toBe(
    own.rowsWritten + countedOlder.rowsWritten + countedNewer.rowsWritten,
  );
});

it("lists a session object that never answers, instead of waiting for it for ever", async () => {
  const hung = crypto.randomUUID();
  const answers = crypto.randomUUID();

  await recordHome(hung);
  await recordHome(answers);
  await countStatements(answers, 2);

  // A wedged object: its RPC never settles, as one stuck in a storage read would not. The route's
  // per-object deadline must fail just that one and answer with everything else.
  await runInDurableObject(owner(), async (agent) => {
    const totals = agent["sessionTotals"].bind(agent);

    agent["sessionTotals"] = (id: PublicSessionId, hours: number, at: number) =>
      id === hung ? new Promise(() => {}) : totals(id, hours, at);
  });

  await signIn();

  const started = Date.now();
  const response = await SELF.fetch("https://worker/api/debug/rows/all?hours=1", { headers });
  const elapsed = Date.now() - started;

  expect(response.status).toBe(200);

  const report = await response.json<RowsAllReport>();

  // The hung object is one listed failure, not a hung route: the deadline is a few seconds.
  expect(elapsed).toBeLessThan(10_000);
  expect(report.sessions.filter((session) => "error" in session)).toEqual([
    { id: hung, error: expect.stringContaining("did not answer within 3000 ms") },
  ]);
  // And the object that answered is still in the total.
  expect(sessionTotals(report, answers).rowsRead).toBeGreaterThanOrEqual(2);
}, 40_000);

it("costs owner no session read while nothing is homed", async () => {
  await signIn();

  // A spy on the storage the meter, the route and the list share, live during the read.
  const list = await runInDurableObject(owner(), async (_, state) =>
    vi.spyOn(state.storage, "list"),
  );

  try {
    const response = await SELF.fetch("https://worker/api/debug/rows/all?hours=1", { headers });

    expect(response.status).toBe(200);

    const report = await response.json<RowsAllReport>();

    expect(report.sessions).toEqual([]);
    expect(report.truncated).toBe(false);
    expect(report.total).toEqual(reportTotals(report.owner));

    const prefixes = list.mock.calls.map(([options]) => String(options?.prefix ?? ""));

    // The spy does see the route's own reads, so the negative below is not vacuous.
    expect(prefixes).toContain(HOUR_KEY_PREFIX);
    // No `home:` prefix is listed and no session object is asked anything: the cached gate's
    // "nothing is homed" answers first.
    expect(prefixes.filter((prefix) => prefix.startsWith("home:"))).toEqual([]);
  } finally {
    list.mockRestore();
  }
});

it("reads the newest session objects only, and says so when it truncates", async () => {
  const homes = Array.from({ length: 51 }, () => crypto.randomUUID());
  const oldest = homes[0] ?? "";

  await signIn();

  for (const id of homes) await recordHome(id);

  // One push per session, in the order recorded: the first one is the oldest.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(
      Object.fromEntries(homes.map((id, at) => [remoteFactsKey(id), factsFor(id, 1_000 + at)])),
    ),
  );

  const response = await SELF.fetch("https://worker/api/debug/rows/all?hours=1", { headers });

  expect(response.status).toBe(200);

  const report = await response.json<RowsAllReport>();
  const ids = report.sessions.map((session) => session.id);

  // The cap is 50, and it is the newest 50: the oldest session is the one left out.
  expect(report.truncated).toBe(true);
  expect(ids).toHaveLength(50);
  expect(ids).not.toContain(oldest);
  expect(ids[0]).toBe(homes.at(-1));
}, 40_000);

it("counts the key-value and RPC work a session object costs owner", async () => {
  await signIn();

  const pushed = factsFor(crypto.randomUUID());

  // A push and an owner-services RPC are key-value and RPC work: no statement the SQL meter sees.
  await owner().sessionFacts(pushed);
  await owner().sessionFacts(pushed);
  await owner().ownerSecrets();
  await owner().ownerGitHub();
  await owner().ownerCoauthor();
  await owner().ownerRefreshCredential("openai");
  await owner().ownerClaudeTransport();
  await owner().ownerPapercut({ action: "toolFailures", options: {} });

  await runInDurableObject(owner(), (agent) => agent["rows"].flush());

  const response = await SELF.fetch("https://worker/api/debug/rows?hours=1", { headers });

  expect(response.status).toBe(200);

  const calls = callsOf(await response.json<RowsReport>());

  // The two refused pushes and every owner-services RPC, in the same report as the rows.
  expect(calls["sessionFacts"]).toBe(2);
  expect(calls["ownerServices.secrets"]).toBe(1);
  expect(calls["ownerServices.github"]).toBe(1);
  expect(calls["ownerServices.coauthor"]).toBe(1);
  expect(calls["ownerServices.refresh"]).toBe(1);
  expect(calls["ownerServices.claudeTransport"]).toBe(1);
  expect(calls["ownerServices.papercut"]).toBe(1);
});

it("flushes calls alone into the hour entry, from the alarm's one-a-minute check", async () => {
  const publicId = crypto.randomUUID();

  const stored = await runInDurableObject(sessionObject(publicId), async (agent, state) => {
    const meter = agent["rows"];

    meter.count("sessionFacts");
    meter.count("sessionFacts");
    meter.count("remoteStatus");

    // The alarm's own check: nothing is due before a minute has passed, so the window is flushed
    // from the same place a statement-driven flush writes its hour.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);

    try {
      await meter.flushIfDue();
    } finally {
      clock.mockRestore();
    }

    return [
      ...(
        await state.storage.list<{ calls: Record<string, number> }>({ prefix: HOUR_KEY_PREFIX })
      ).values(),
    ].map((hour) => hour.calls);
  });

  expect(stored).toEqual([{ sessionFacts: 2, remoteStatus: 1 }]);
});

it("flushes calls alone from the next counted call, on the statement path's minute cadence", async () => {
  // A remote child pushing facts keeps `owner` busy without any SQL of its own, and with no harness
  // work to arm the alarm: the counted call itself must close the window, or the hour stays empty.
  const stored = await runInDurableObject(
    env.AGENT.getByName(`rows-calls-${crypto.randomUUID()}`),
    async (_agent, state) => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        vi.setSystemTime(new Date("2026-01-09T10:00:00.000Z"));

        const meter = new RowsMeter(state.storage);

        meter.count("sessionFacts");
        meter.count("remoteStatus");

        // Not due yet: nothing is written, exactly as a statement's window is not.
        expect((await state.storage.list({ prefix: HOUR_KEY_PREFIX })).size).toBe(0);

        // A minute later the next counted call closes the window; no alarm, no statement.
        vi.setSystemTime(new Date("2026-01-09T10:01:00.000Z"));
        meter.count("sessionFacts");
        // Waits for the queued write (the flush itself is fire-and-forget, as a statement's is).
        await meter.flush();

        return [
          ...(
            await state.storage.list<{ calls: Record<string, number> }>({ prefix: HOUR_KEY_PREFIX })
          ).values(),
        ].map((hour) => hour.calls);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // The call that closed the window is in it, exactly as the statement that closes a window is.
  expect(stored).toEqual([{ sessionFacts: 2, remoteStatus: 1 }]);
});

it("reads one UTC hour across every object in the aggregate", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);

  // The session object counts its rows in the 2026-01-09 10:00 UTC hour.
  await runInDurableObject(sessionObject(publicId), async (agent) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-09T10:30:00.000Z"));

    try {
      const meter = agent["rows"];

      meter.sql.exec("CREATE TABLE meter_window (x INTEGER)");
      meter.sql.exec("INSERT INTO meter_window (x) VALUES (1), (2)");
      meter.sql.exec("SELECT x FROM meter_window").toArray();
      await meter.flush();
    } finally {
      clock.mockRestore();
    }
  });

  // The hour a report is asked for comes from the moment it is given, not from the object's clock:
  // the same object keeps its 10:00 bucket for one moment and drops it for the next hour's.
  const window = Date.parse("2026-01-09T10:59:59.000Z");
  const later = Date.parse("2026-01-09T11:00:01.000Z");
  const sameHour = await sessionObject(publicId).sessionRowsReport(1, window);

  expect(sameHour.hours.map((hour) => hour.hour)).toEqual(["2026-01-09T10:00:00.000Z"]);
  expect((await sessionObject(publicId).sessionRowsReport(1, later)).hours).toEqual([]);

  // The aggregate captures one moment and asks every object it sums with it, so a boundary crossed
  // mid-fan-out cannot drop a session's bucket while `owner` keeps the same hour.
  const result = await runInDurableObject(owner(), async (agent) => {
    const seen: number[] = [];
    const answer = agent["sessionRows"].bind(agent);

    agent["sessionRows"] = async (id: PublicSessionId, hours: number, at: number) => {
      seen.push(at);

      return answer(id, hours, at);
    };

    const clock = vi.spyOn(Date, "now").mockReturnValue(window);

    try {
      return { captured: window, seen, report: await agent.allRowsReport(1) };
    } finally {
      clock.mockRestore();
    }
  });

  // One moment for the whole report, and it is the one `owner`'s own hours were read with.
  expect(result.seen).toEqual([result.captured]);
  expect(Date.parse(result.report.owner.now)).toBe(result.captured);

  // With that moment the session's 10:00 bucket is in the total; with its own clock it would not be.
  expect(result.report.sessions).toHaveLength(1);
  expect(sessionTotals(result.report, publicId).rowsRead).toBeGreaterThanOrEqual(2);
});
