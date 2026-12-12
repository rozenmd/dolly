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

const owner = () => env.AGENT.getByName("owner");

const sessionObject = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

async function recordHome(publicId: string, parent = "90001") {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [`home:${publicId}`]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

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

async function countStatements(publicId: string, statements: number) {
  await runInDurableObject(sessionObject(publicId), async (agent) => {
    const meter = agent["rows"];

    meter.sql.exec("CREATE TABLE IF NOT EXISTS probe_rows (x INTEGER)");

    for (let x = 0; x < statements; x++) meter.sql.exec("INSERT INTO probe_rows (x) VALUES (?)", x);

    meter.sql.exec("SELECT x FROM probe_rows").toArray();

    await meter.flush();
  });
}

function sessionTotals(report: RowsAllReport, id: string): RowsTotals {
  const entry = report.sessions.find((session) => session.id === id);

  if (entry === undefined || "error" in entry) throw new Error(`${id} did not answer`);

  return entry.totals;
}

async function writeBigRows(stub: ReturnType<typeof owner>) {
  await runInDurableObject(stub, async (agent) => {
    const meter = agent["rows"];

    meter.sql.exec("CREATE TABLE IF NOT EXISTS meter_size (x TEXT)");
    meter.sql.exec("INSERT INTO meter_size (x) VALUES (?)", "x".repeat(200_000));
    await meter.flush();
  });
}

const callsOf = (report: RowsReport) => reportTotals(report).calls;

beforeEach(async () => {
  await reset();
                                                                                                     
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

  expect((await SELF.fetch(path(publicId))).status).toBe(401);
  expect((await SELF.fetch(path(publicId, 0), { headers })).status).toBe(400);
  expect((await SELF.fetch(path(publicId, 49), { headers })).status).toBe(400);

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

  expect(probe).toMatchObject({ statements: 1, rowsRead: 3 });
  expect(hour?.keys.some((key) => key.statement === "insert probe_rows")).toBe(true);
});

it("reports each object's SQLite database size, growing with what the object stores", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);
  await signIn();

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
                                                                               
  expect(ownerBefore.databaseSize).toBe(await stored(owner()));

  const sessionBefore = await read<RowsReport>(`/api/debug/rows/${publicId}?hours=1`);

  expect(Number.isInteger(sessionBefore.databaseSize)).toBe(true);
  expect(sessionBefore.databaseSize).toBeGreaterThan(0);
  expect(sessionBefore.databaseSize).toBe(await stored(sessionObject(publicId)));

  const all = await read<RowsAllReport>("/api/debug/rows/all?hours=1");

  expect(all.owner.databaseSize).toBe(ownerBefore.databaseSize);
  expect(all.sessions.find((session) => session.id === publicId)).toMatchObject({
    databaseSize: sessionBefore.databaseSize,
  });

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

      expect("owner" in body ? body.owner.databaseSize : body.databaseSize).toBeGreaterThan(0);
    }

    expect(ownerExec).not.toHaveBeenCalled();
    expect(sessionExec).not.toHaveBeenCalled();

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

  const guessed = mintObjectSessionId();

  await signIn();

  const response = await SELF.fetch(`https://worker/api/debug/rows/${guessed}?hours=1`, {
    headers,
  });

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Session not found" });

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

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [remoteFactsKey(older)]: factsFor(older, 1),
      [remoteFactsKey(newer)]: factsFor(newer, 2),
    }),
  );

  await countStatements(older, 2);
  await countStatements(newer, 5);

  await runInDurableObject(owner(), async (agent) => {
    const meter = agent["rows"];

    meter.sql.exec("CREATE TABLE meter_owner (x INTEGER)");
    meter.sql.exec("INSERT INTO meter_owner (x) VALUES (1), (2), (3)");
    meter.sql.exec("SELECT x FROM meter_owner").toArray();
    await meter.flush();
  });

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

  expect(
    report.owner.hours.at(-1)?.keys.some((key) => key.statement === "select meter_owner"),
  ).toBe(true);

  expect(report.sessions.map((session) => session.id)).toEqual([newer, older, failed]);
  expect(report.sessions.at(-1)).toEqual({ id: failed, error: "the object did not answer" });

  const countedOlder = sessionTotals(report, older);
  const countedNewer = sessionTotals(report, newer);

  expect(countedOlder.rowsRead).toBeGreaterThanOrEqual(2);
  expect(countedNewer.rowsRead).toBeGreaterThanOrEqual(5);
  expect(countedNewer.rowsRead).toBeGreaterThan(countedOlder.rowsRead);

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

  expect(elapsed).toBeLessThan(10_000);
  expect(report.sessions.filter((session) => "error" in session)).toEqual([
    { id: hung, error: expect.stringContaining("did not answer within 3000 ms") },
  ]);
                                                        
  expect(sessionTotals(report, answers).rowsRead).toBeGreaterThanOrEqual(2);
}, 40_000);

it("costs owner no session read while nothing is homed", async () => {
  await signIn();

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

    expect(prefixes).toContain(HOUR_KEY_PREFIX);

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

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(
      Object.fromEntries(homes.map((id, at) => [remoteFactsKey(id), factsFor(id, 1_000 + at)])),
    ),
  );

  const response = await SELF.fetch("https://worker/api/debug/rows/all?hours=1", { headers });

  expect(response.status).toBe(200);

  const report = await response.json<RowsAllReport>();
  const ids = report.sessions.map((session) => session.id);

  expect(report.truncated).toBe(true);
  expect(ids).toHaveLength(50);
  expect(ids).not.toContain(oldest);
  expect(ids[0]).toBe(homes.at(-1));
}, 40_000);

it("counts the key-value and RPC work a session object costs owner", async () => {
  await signIn();

  const pushed = factsFor(crypto.randomUUID());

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

  const stored = await runInDurableObject(
    env.AGENT.getByName(`rows-calls-${crypto.randomUUID()}`),
    async (_agent, state) => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        vi.setSystemTime(new Date("2026-01-09T10:00:00.000Z"));

        const meter = new RowsMeter(state.storage);

        meter.count("sessionFacts");
        meter.count("remoteStatus");

        expect((await state.storage.list({ prefix: HOUR_KEY_PREFIX })).size).toBe(0);

        vi.setSystemTime(new Date("2026-01-09T10:01:00.000Z"));
        meter.count("sessionFacts");
                                                                                                 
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

  expect(stored).toEqual([{ sessionFacts: 2, remoteStatus: 1 }]);
});

it("reads one UTC hour across every object in the aggregate", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);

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

  const window = Date.parse("2026-01-09T10:59:59.000Z");
  const later = Date.parse("2026-01-09T11:00:01.000Z");
  const sameHour = await sessionObject(publicId).sessionRowsReport(1, window);

  expect(sameHour.hours.map((hour) => hour.hour)).toEqual(["2026-01-09T10:00:00.000Z"]);
  expect((await sessionObject(publicId).sessionRowsReport(1, later)).hours).toEqual([]);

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

  expect(result.seen).toEqual([result.captured]);
  expect(Date.parse(result.report.owner.now)).toBe(result.captured);

  expect(result.report.sessions).toHaveLength(1);
  expect(sessionTotals(result.report, publicId).rowsRead).toBeGreaterThanOrEqual(2);
});
