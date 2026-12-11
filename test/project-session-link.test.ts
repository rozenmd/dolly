import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import { projectObjectName } from "../src/projects";
import { mintPublicId } from "../src/session-id";
import { headers, signIn } from "./session";

/**
 * An issue's linked spawn session (`issue.session_id`), through the project object and the HTTP
 * view the web app reads. The link is metadata the `spawn_task` tool writes once a child exists:
 * one session per issue, last spawn wins, and an issue stored before the column reads `null`.
 */

const NOW = 1_700_000_000_000;

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName("projects");

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

function inObject<T>(name: string, run: (sql: SqlStorage) => T) {
  return runInDurableObject(env.PROJECTS.getByName(name), (_instance, state) =>
    run(state.storage.sql),
  );
}

async function newProject(code = "ACME") {
  await directory().createProject(NOW, { code, title: `${code} work`, requestId: uuid() });
}

async function newIssue(title = "An issue") {
  return (
    await projectObject("ACME").createIssue(NOW, { title, author: "owner", requestId: uuid() })
  ).issue;
}

beforeEach(signIn);

it("links a session to an issue once, and answers the link in every read", async () => {
  await newProject();
  await directory().setSettings({ enabled: true });

  const issue = await newIssue();
  const session = mintPublicId();

  const linked = await projectObject("ACME").linkSession(NOW + 1, {
    number: issue.number,
    session,
    requestId: uuid(),
  });

  expect(linked.issue.sessionId).toBe(session);
  expect(linked.issue.updatedAt).toBe(NOW + 1);

  // The same request id is the same answer, and a repeat for the same session writes nothing.
  expect(await projectObject("ACME").getIssue({ number: issue.number })).toMatchObject({
    issue: { sessionId: session },
  });

  const replaced = mintPublicId();

  await expect(
    projectObject("ACME").linkSession(NOW + 2, {
      number: issue.number,
      session: replaced,
      requestId: uuid(),
    }),
  ).resolves.toMatchObject({ issue: { sessionId: replaced } });

  await expect(projectObject("ACME").listIssues({})).resolves.toMatchObject({
    issues: [{ number: issue.number, sessionId: replaced }],
  });

  // The HTTP view carries the same field, normalized to null on an older object's answer.
  const response = await SELF.fetch(`https://worker/api/projects/ACME/issues/${issue.number}`, {
    headers,
  });

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    issue: { number: issue.number, sessionId: replaced },
  });
});

it("replays an answer recorded before sessionId as null", async () => {
  await newProject();

  const requestId = uuid();

  const created = await projectObject("ACME").createIssue(NOW, {
    title: "Recorded before the link",
    author: "owner",
    requestId,
  });

  // Rewrite the recorded answer as the previous build wrote it: no `sessionId` field at all.
  const { sessionId: _sessionId, ...older } = created.issue;

  await inObject("project-ACME", (sql) => {
    sql.exec(
      "UPDATE request SET result = ? WHERE request_key = ?",
      JSON.stringify({ issue: older }),
      requestId,
    );
  });

  await expect(
    projectObject("ACME").createIssue(NOW + 1, {
      title: "A different title the retry ignores",
      author: "owner",
      requestId,
    }),
  ).resolves.toMatchObject({
    issue: { number: 1, title: "Recorded before the link", sessionId: null },
  });
});

it("reads an issue written before session_id, then links it after the upgrade", async () => {
  await newProject();

  // A project object at schema 3: its issue table has no session_id column, and its issue answer
  // was recorded without the field.
  await inObject("project-ACME", (sql) => {
    sql.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
    sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '3')");
    sql.exec(`CREATE TABLE seq (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
    sql.exec("INSERT INTO seq (name, value) VALUES ('item', 1)");
    sql.exec(`CREATE TABLE issue (
      number INTEGER PRIMARY KEY,
      epic_number INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL CHECK(status IN ('needs you','in review','done')),
      status_by TEXT,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      done_at INTEGER
    )`);
    sql.exec(`CREATE TABLE comment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_kind TEXT NOT NULL CHECK(item_kind IN ('issue','epic')),
      item_number INTEGER NOT NULL,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
    sql.exec(
      `INSERT INTO issue (number, epic_number, title, description, status, status_by, author,
        author_title, created_at, updated_at, done_at)
       VALUES (1, NULL, 'Older issue', NULL, 'needs you', NULL, 'owner', NULL, ?, ?, NULL)`,
      NOW,
      NOW,
    );
  });

  await expect(projectObject("ACME").getIssue({ number: 1 })).resolves.toMatchObject({
    issue: { number: 1, sessionId: null },
  });

  const session = mintPublicId();

  await expect(
    projectObject("ACME").linkSession(NOW + 1, {
      number: 1,
      session,
      requestId: uuid(),
    }),
  ).resolves.toMatchObject({ issue: { number: 1, sessionId: session } });

  const schema = await inObject("project-ACME", (sql) => ({
    version: sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
      .toArray()[0]?.value,
    columns: sql
      .exec<{ name: string }>("PRAGMA table_info(issue)")
      .toArray()
      .map((row) => row.name),
  }));

  expect(schema.version).toBe("4");
  expect(schema.columns).toContain("session_id");
});

it("refuses a session name longer than the 128-character column", async () => {
  await newProject();
  await directory().setSettings({ enabled: true });

  const issue = await newIssue();

  await runInDurableObject(projectObject("ACME"), async (instance) => {
    await expect(
      instance.linkSession(NOW + 1, {
        number: issue.number,
        session: "x".repeat(129),
        requestId: uuid(),
      }),
    ).rejects.toThrow(/session/);
  });
});
