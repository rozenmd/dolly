import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import { projectObjectName, type Projects } from "../src/projects";

/**
 * The issue, comment, archive and rename calls of the projects objects (src/projects.ts), against
 * real Durable Objects and real SQLite storage: the directory named `projects` and one object per
 * project named `project-<CODE>`.
 *
 * Nothing calls the class from the Worker yet, so these tests are the only proof that its answers,
 * its numbers, its paging and its additive version 1 → version 2 upgrade work; test/storage.ts
 * resets this namespace between tests.
 *
 * Successful calls go through the RPC stub, as a caller will. A refusal is asserted on the object
 * itself (`call`), because this runtime also reports every error thrown across RPC as an uncaught
 * exception of its own, which would flood the log with errors the test already expected.
 */

const NOW = 1_700_000_000_000;
const LATER = NOW + 1_000;

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName("projects");

beforeEach(async () => {
  // This file covers the directory's own calls; the default-on routes have their own test file.
  await directory().setSettings({ enabled: false });
});

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

/** One call on the object itself: a refusal is an ordinary exception, not a transport error. */
function call<T>(name: string, run: (instance: Projects) => T) {
  return runInDurableObject(env.PROJECTS.getByName(name), (instance) => run(instance));
}

/** One synchronous read or write inside an object, through its own SQLite handle. */
function inObject<T>(name: string, run: (sql: SqlStorage) => T) {
  return runInDurableObject(env.PROJECTS.getByName(name), (_instance, state) =>
    run(state.storage.sql),
  );
}

function count(sql: SqlStorage, table: string) {
  return sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).toArray()[0]?.count;
}

/** Anything one of the new directory calls answers, for the loop that refuses them by role. */
type DirectoryAnswer =
  | Awaited<ReturnType<Projects["listProjects"]>>
  | Awaited<ReturnType<Projects["resolve"]>>
  | Awaited<ReturnType<Projects["archiveProject"]>>
  | Awaited<ReturnType<Projects["settings"]>>;

/** The fields a create call can be given on top of its title, author and request id. */
type Extra = {
  description?: string;
  status?: "needs you" | "in review" | "done";
  epicNumber?: number;
  authorTitle?: string;
};

/** Open one issue the way a caller does, with the fields a test does not care about defaulted. */
function newIssue(code: string, title: string, at: number, extra: Extra = {}) {
  return projectObject(code).createIssue(at, {
    title,
    author: "owner",
    requestId: uuid(),
    ...extra,
  });
}

/** Say something on an issue the way a caller does. */
function newComment(code: string, number: number, body: string, at: number) {
  return projectObject(code).addComment(at, {
    itemKind: "issue",
    itemNumber: number,
    body,
    author: "owner",
    requestId: uuid(),
  });
}

/**
 * The tables version 1 created, verbatim, so an object the already-deployed code left in the wild
 * can be upgraded here: the tests build one by hand and then call this version's methods on it.
 */
function versionOneSchema(sql: SqlStorage, role: "directory" | "project") {
  sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);
  sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')`);
  sql.exec(`CREATE TABLE IF NOT EXISTS request (
    request_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    result TEXT NOT NULL,
    at INTEGER NOT NULL
  )`);

  if (role === "directory") {
    sql.exec(`CREATE TABLE IF NOT EXISTS project (
      code TEXT PRIMARY KEY COLLATE NOCASE,
      title TEXT NOT NULL,
      description TEXT,
      owner_session TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS member (
      public_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      via TEXT,
      at INTEGER NOT NULL
    )`);

    return;
  }

  sql.exec(`CREATE TABLE IF NOT EXISTS seq (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);

  sql.exec(`CREATE TABLE IF NOT EXISTS epic (
    number INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    author TEXT NOT NULL,
    author_title TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);

  sql.exec(`CREATE TABLE IF NOT EXISTS issue (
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

  sql.exec(`CREATE TABLE IF NOT EXISTS comment (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_kind TEXT NOT NULL CHECK(item_kind IN ('issue','epic')),
    item_number INTEGER NOT NULL,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    author_title TEXT,
    created_at INTEGER NOT NULL
  )`);

  sql.exec(`CREATE INDEX IF NOT EXISTS comment_item ON comment (item_kind, item_number, id)`);

  sql.exec(`CREATE TABLE IF NOT EXISTS issue_pull (
    issue_number INTEGER NOT NULL,
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT,
    state TEXT,
    title TEXT,
    checked_at INTEGER,
    PRIMARY KEY(issue_number, repository, number)
  )`);
}

it("does not bootstrap GEN from resolve while the tracker is disabled", async () => {
  // Run the refusal on the object itself: this runtime also reports an RPC rejection as an
  // uncaught error, even when the awaiting test catches it.
  await expect(call("projects", (object) => object.resolve({ code: "GEN" }))).rejects.toThrow(
    /Project `GEN` was not found/,
  );

  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(0);
  expect(
    await inObject("projects", (sql) =>
      sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'general_bootstrap'")
        .toArray(),
    ),
  ).toEqual([]);
});

it("creates an issue, numbering it from the sequence epics share", async () => {
  const first = await projectObject("ACME").createIssue(NOW, {
    title: "The export drops the last row",
    description: "Reproduced twice.",
    author: "session-abc123",
    authorTitle: "A session",
    requestId: uuid(),
  });

  // A create opens the issue `in review`, records the author but no `status_by` (a create is not a
  // status change), and leaves `done_at` null: the whole answer is what a screen renders.
  expect(first.issue).toEqual({
    number: 1,
    code: "ACME",
    key: "ACME-1",
    epicNumber: null,
    sessionId: null,
    title: "The export drops the last row",
    description: "Reproduced twice.",
    status: "in review",
    statusBy: null,
    author: "session-abc123",
    authorTitle: "A session",
    createdAt: NOW,
    updatedAt: NOW,
    doneAt: null,
  });

  const second = await newIssue("ACME", "A second issue", NOW + 1);

  expect(second.issue).toMatchObject({
    number: 2,
    code: "ACME",
    key: "ACME-2",
    description: null,
    author: "owner",
    authorTitle: null,
    status: "in review",
  });

  // Issues and epics share ONE sequence: an epic that took number 3 by hand leaves the next issue
  // at 4, so `ACME-3` names the epic and nothing else.
  await inObject(projectObjectName("ACME"), (sql) => {
    sql.exec(
      "INSERT INTO seq (name, value) VALUES ('item', 3) ON CONFLICT(name) DO UPDATE SET value = 3",
    );
    sql.exec(
      `INSERT INTO epic (number, title, author, created_at, updated_at)
       VALUES (3, 'An epic', 'someone', ?, ?)`,
      NOW,
      NOW,
    );
  });

  const fourth = await newIssue("ACME", "After the epic", NOW + 2);

  expect(fourth.issue.number).toBe(4);
  expect(fourth.issue.key).toBe("ACME-4");

  // The epic a create names must exist before a number is spent on the issue.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.createIssue(NOW, {
        title: "Names a missing epic",
        author: "owner",
        epicNumber: 99,
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/Epic `ACME-99` was not found/);

  expect(await inObject(projectObjectName("ACME"), (sql) => count(sql, "issue"))).toBe(3);

  // An issue may open on an epic that exists, and a create may name its status.
  const onEpic = await newIssue("ACME", "On the epic", NOW + 3, { epicNumber: 3, status: "done" });

  expect(onEpic.issue).toMatchObject({ number: 5, epicNumber: 3, status: "done", doneAt: NOW + 3 });

  await expect(projectObject("ACME").describe()).resolves.toEqual({
    code: "ACME",
    schemaVersion: 4,
    codeRevision: 0,
    counts: { needsYou: 0, inReview: 3, done: 1, epics: 1 },
  });
});

it("answers a repeated requestId and refuses one used for another kind", async () => {
  const requestId = uuid();

  const first = await projectObject("ACME").createIssue(NOW, {
    title: "First",
    author: "owner",
    requestId,
  });

  // The same request id returns the recorded answer, even when the input is spelled differently.
  await expect(
    projectObject("ACME").createIssue(LATER, {
      title: "A different title",
      author: "someone",
      requestId,
    }),
  ).resolves.toEqual(first);

  expect(
    await inObject(projectObjectName("ACME"), (sql) => ({
      issues: count(sql, "issue"),
      requests: count(sql, "request"),
    })),
  ).toEqual({ issues: 1, requests: 1 });

  // The same id cannot answer a different kind of call.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.updateIssue(LATER, {
        number: first.issue.number,
        title: "Ignored",
        by: "owner",
        requestId,
      }),
    ),
  ).rejects.toThrow(/already answered a `create-issue`/);

  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.addComment(LATER, {
        itemKind: "issue",
        itemNumber: first.issue.number,
        body: "Ignored",
        author: "owner",
        requestId,
      }),
    ),
  ).rejects.toThrow(/already answered a `create-issue`/);

  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.setCode(LATER, { code: "ZENO", revision: 1, requestId }),
    ),
  ).rejects.toThrow(/already answered a `create-issue`/);

  // None of the refusals wrote anything: the issue is exactly as the create left it.
  await expect(
    projectObject("ACME").getIssue({ number: first.issue.number }),
  ).resolves.toMatchObject({ issue: first.issue, comments: [] });
});

it("reads one issue with its comments paged and the pulls linked to it", async () => {
  const { issue } = await newIssue("ACME", "A thread", NOW);

  for (const [index, body] of ["one", "two", "three"].entries())
    await newComment("ACME", issue.number, body, NOW + index + 1);

  // Linking is a later step, so the link is written here as that step will: the read must still
  // answer it, because a screen shows the pulls an issue already has.
  await inObject(projectObjectName("ACME"), (sql) =>
    sql.exec(
      `INSERT INTO issue_pull (issue_number, repository, number, url, state, title, checked_at)
       VALUES (?, 'acme/example', 12, 'https://example.test/acme/example/12', 'open', 'A pull', ?)`,
      issue.number,
      NOW,
    ),
  );

  const page = await projectObject("ACME").getIssue({ number: issue.number, limit: 2 });

  expect(page.issue).toMatchObject({ number: issue.number, key: "ACME-1" });
  expect(page.comments.map((comment) => comment.body)).toEqual(["one", "two"]);
  expect(page.comments[0]).toEqual({
    id: page.comments[0]?.id,
    itemKind: "issue",
    itemNumber: issue.number,
    body: "one",
    author: "owner",
    authorTitle: null,
    createdAt: NOW + 1,
  });
  expect(page.nextAfter).toBe(page.comments[1]?.id);
  expect(page.pulls).toEqual([
    {
      repository: "acme/example",
      number: 12,
      url: "https://example.test/acme/example/12",
      state: "open",
      title: "A pull",
      checkedAt: NOW,
    },
  ]);

  const last = await projectObject("ACME").getIssue({
    number: issue.number,
    after: page.nextAfter ?? 0,
    limit: 2,
  });

  expect(last.comments.map((comment) => comment.body)).toEqual(["three"]);
  expect(last.nextAfter).toBeNull();

  // A limit past the maximum is clamped rather than refused, and the default page is 20.
  const clamped = await projectObject("ACME").getIssue({ number: issue.number, limit: 1_000 });

  expect(clamped.comments).toHaveLength(3);

  // A comment is activity on the issue, so the list a screen reads shows it as just updated.
  await expect(projectObject("ACME").listIssues({ limit: 1 })).resolves.toMatchObject({
    issues: [{ number: issue.number, updatedAt: NOW + 3 }],
  });
});

it("lists issues newest update first and pages stably across an insert", async () => {
  const created = [];

  for (let index = 0; index < 5; index++)
    created.push((await newIssue("ACME", `Issue ${index}`, NOW + index)).issue);

  const first = await projectObject("ACME").listIssues({ limit: 2 });

  // Newest update first: the fifth issue was written last, and the number breaks every tie.
  expect(first.issues.map((issue) => issue.key)).toEqual(["ACME-5", "ACME-4"]);
  expect(first.counts).toEqual({ needsYou: 0, inReview: 5, done: 0, epics: 0 });
  expect(first.nextAfter).toEqual({ updatedAt: NOW + 3, number: 4 });

  // An issue written between two pages is newer than anything paged already, so it lands above the
  // cursor: the pages neither repeat an issue nor skip one that existed when the first was read.
  const inserted = (await newIssue("ACME", "Opened between pages", NOW + 100)).issue;

  const second = await projectObject("ACME").listIssues({
    after: first.nextAfter ?? undefined,
    limit: 2,
  });

  expect(second.issues.map((issue) => issue.key)).toEqual(["ACME-3", "ACME-2"]);

  const third = await projectObject("ACME").listIssues({
    after: second.nextAfter ?? undefined,
    limit: 2,
  });

  expect(third.issues.map((issue) => issue.key)).toEqual(["ACME-1"]);
  expect(third.nextAfter).toBeNull();

  const seen = [...first.issues, ...second.issues, ...third.issues].map((issue) => issue.number);

  expect(new Set(seen).size).toBe(seen.length);
  expect(new Set(seen)).toEqual(new Set(created.map((issue) => issue.number)));

  // An insert above the cursor is not part of that traversal at all — only a fresh read from the
  // top shows it — so these pages are not a complete listing of a project being written to.
  expect([...second.issues, ...third.issues].map((issue) => issue.key)).not.toContain(inserted.key);

  // A page from the top now starts with the issue written between the earlier pages.
  const fromTop = await projectObject("ACME").listIssues({ limit: 1 });

  expect(fromTop.issues.map((issue) => issue.key)).toEqual([inserted.key]);
});

it("starts a page from its own cursor, a fractional timestamp included", async () => {
  // The write clock accepts any positive finite instant, and SQLite keeps a fractional one in an
  // INTEGER-affinity column: a cursor this object answers must be one it accepts back.
  await newIssue("ACME", "Written at a half second", NOW + 0.5);
  await newIssue("ACME", "Written a second later", NOW + 1);

  const first = await projectObject("ACME").listIssues({ limit: 1 });

  expect(first.issues.map((issue) => issue.key)).toEqual(["ACME-2"]);
  expect(first.nextAfter).toEqual({ updatedAt: NOW + 1, number: 2 });

  const second = await projectObject("ACME").listIssues({
    after: first.nextAfter ?? undefined,
    limit: 1,
  });

  expect(second.issues.map((issue) => issue.key)).toEqual(["ACME-1"]);
  expect(second.issues[0]?.updatedAt).toBe(NOW + 0.5);
  expect(second.nextAfter).toBeNull();

  // The same round trip from a cursor that is itself fractional.
  const third = await projectObject("ACME").listIssues({ limit: 20 });
  const fraction = third.issues.at(-1);

  expect(fraction?.updatedAt).toBe(NOW + 0.5);

  await expect(
    projectObject("ACME").listIssues({
      after: { updatedAt: fraction?.updatedAt ?? 0, number: fraction?.number ?? 0 },
    }),
  ).resolves.toMatchObject({ issues: [], nextAfter: null });
});

it("keeps a fixed order for issues that share one updated_at, one page at a time", async () => {
  // Two issues written at the same instant: the `number` tie-break is what gives them a fixed
  // relative order, and the cursor has to carry it — without it a page boundary between two rows
  // that share a timestamp loses one of them.
  await newIssue("ACME", "Same instant, first", NOW);
  await newIssue("ACME", "Same instant, second", NOW);

  const first = await projectObject("ACME").listIssues({ limit: 1 });

  expect(first.issues.map((issue) => issue.key)).toEqual(["ACME-2"]);
  expect(first.nextAfter).toEqual({ updatedAt: NOW, number: 2 });

  const second = await projectObject("ACME").listIssues({
    after: first.nextAfter ?? undefined,
    limit: 1,
  });

  expect(second.issues.map((issue) => issue.key)).toEqual(["ACME-1"]);
  expect(second.nextAfter).toBeNull();

  // Three sharing the instant: three pages of one, every issue exactly once.
  await newIssue("ACME", "Same instant, third", NOW);

  const pages: string[] = [];
  let after: { updatedAt: number; number: number } | undefined;

  for (;;) {
    const page = await projectObject("ACME").listIssues(
      after === undefined ? { limit: 1 } : { after, limit: 1 },
    );

    pages.push(...page.issues.map((issue) => issue.key));

    if (page.nextAfter === null) break;

    after = page.nextAfter;
  }

  expect(pages).toEqual(["ACME-3", "ACME-2", "ACME-1"]);
});

it("never moves updated_at backwards, and leaves done_at at the moment reported", async () => {
  const first = await newIssue("ACME", "Written at 100", NOW + 100);
  const second = await newIssue("ACME", "Written at 50", NOW + 50);

  // Page one is read before the writes below, as a screen's traversal would be.
  const page = await projectObject("ACME").listIssues({ limit: 1 });

  expect(page.issues.map((issue) => issue.key)).toEqual([first.issue.key]);
  expect(page.nextAfter).toEqual({ updatedAt: NOW + 100, number: first.issue.number });

  // A caller whose clock is behind cannot pull the issue below the cursor it has already passed…
  const updated = await projectObject("ACME").updateIssue(NOW + 10, {
    number: first.issue.number,
    title: "Retitled with a clock behind",
    by: "owner",
    requestId: uuid(),
  });

  expect(updated.issue).toMatchObject({
    title: "Retitled with a clock behind",
    updatedAt: NOW + 100,
  });

  // …and a comment from the same behind clock leaves the issue where it was, while the comment
  // keeps the moment its writer reported: a thread is ordered by id, not by time.
  await newComment("ACME", first.issue.number, "Behind", NOW + 5);

  await expect(
    projectObject("ACME").getIssue({ number: first.issue.number }),
  ).resolves.toMatchObject({
    issue: { updatedAt: NOW + 100 },
    comments: [{ body: "Behind", createdAt: NOW + 5 }],
  });

  // The traversal in progress does not see the already-read issue again.
  const rest = await projectObject("ACME").listIssues({
    after: page.nextAfter ?? undefined,
    limit: 10,
  });

  expect(rest.issues.map((issue) => issue.key)).toEqual([second.issue.key]);

  // `done_at` is deliberately NOT clamped: it is the moment the caller reported the move to
  // `done`, behind its own activity or not, because nothing orders or pages by it and clamping
  // would report a moment the transition did not happen.
  const finished = await projectObject("ACME").updateIssue(NOW + 7, {
    number: second.issue.number,
    status: "done",
    by: "owner",
    requestId: uuid(),
  });

  expect(finished.issue).toMatchObject({ status: "done", doneAt: NOW + 7, updatedAt: NOW + 50 });

  // The answer and a later read agree about both instants.
  await expect(
    projectObject("ACME").getIssue({ number: second.issue.number }),
  ).resolves.toMatchObject({
    issue: { status: "done", doneAt: NOW + 7, updatedAt: NOW + 50 },
  });
});

it("orders a traversal by activity, so a commented issue moves above the cursor", async () => {
  // The list a screen reads is a LIVE activity list: an issue that gains a comment between two
  // pages moves to the top, so the rest of that traversal does not return it — it is above the
  // reader, and reading page one again (or refreshing) is where it is seen. This test pins that
  // contract, so a later change to a snapshot order has to say so here.
  const first = await newIssue("ACME", "Page one", NOW + 300);
  const unread = await newIssue("ACME", "Not read yet", NOW + 100);
  const third = await newIssue("ACME", "Also unread", NOW + 200);

  const page = await projectObject("ACME").listIssues({ limit: 1 });

  expect(page.issues.map((issue) => issue.key)).toEqual([first.issue.key]);
  expect(page.nextAfter).toEqual({ updatedAt: NOW + 300, number: first.issue.number });

  await newComment("ACME", unread.issue.number, "Activity moves me up", NOW + 400);

  const rest = await projectObject("ACME").listIssues({
    after: page.nextAfter ?? undefined,
    limit: 20,
  });

  expect(rest.issues.map((issue) => issue.key)).toEqual([third.issue.key]);

  // The moved issue is not lost: it is at the top of the list, where the next read from page one
  // shows it.
  const top = await projectObject("ACME").listIssues({ limit: 1 });

  expect(top.issues.map((issue) => issue.key)).toEqual([unread.issue.key]);
});

it("applies a rename's sync in revision order, so a delayed one cannot undo a newer rename", async () => {
  await directory().createProject(NOW, { code: "ACME", title: "Acme work", requestId: uuid() });

  const first = await directory().renameProjectCode(NOW + 1, {
    code: "ACME",
    newCode: "ZENO",
    requestId: uuid(),
  });

  expect(first.codeRevision).toBe(1);

  const second = await directory().renameProjectCode(NOW + 2, {
    code: "ZENO",
    newCode: "NOVA",
    requestId: uuid(),
  });

  expect(second.codeRevision).toBe(2);

  // The newer rename's sync lands first.
  await expect(
    projectObject("ACME").setCode(NOW + 3, { code: "NOVA", revision: 2, requestId: uuid() }),
  ).resolves.toEqual({ code: "NOVA", revision: 2 });

  // The delayed sync of the first rename is older than what the object applied: it changes nothing
  // and says which code the object does answer under.
  await expect(
    projectObject("ACME").setCode(NOW + 4, { code: "ZENO", revision: 1, requestId: uuid() }),
  ).resolves.toEqual({ code: "NOVA", revision: 2 });

  await expect(projectObject("ACME").describe()).resolves.toMatchObject({
    code: "NOVA",
    codeRevision: 2,
  });
  await expect(projectObject("ACME").describe({ code: "NOVA" })).resolves.toMatchObject({
    code: "NOVA",
  });
  await expect(
    call(projectObjectName("ACME"), (object) => object.describe({ code: "ZENO" })),
  ).rejects.toThrow(/answers only for its own code/);

  // The directory and the object agree, and issue keys follow the newest rename.
  await expect(directory().resolve({ code: "ACME" })).resolves.toEqual({
    code: "NOVA",
    objectName: "project-ACME",
    codeRevision: 2,
    archivedAt: null,
  });

  expect((await newIssue("ACME", "After both renames", NOW + 5)).issue.key).toBe("NOVA-1");

  // A sync naming a revision below 1, or no revision at all, is refused by field name; so is a
  // code the directory could never have handed out.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.setCode(NOW, { code: "ZENO", revision: 0, requestId: uuid() }),
    ),
  ).rejects.toThrow(/failed: revision/);

  for (const code of ["GEN", "AB", "A1B"])
    await expect(
      call(projectObjectName("ACME"), (object) =>
        object.setCode(NOW, { code, revision: 3, requestId: uuid() }),
      ),
    ).rejects.toThrow(/failed: code/);

  // None of those refusals moved the code the object answers under, or its revision.
  await expect(projectObject("ACME").describe()).resolves.toMatchObject({
    code: "NOVA",
    codeRevision: 2,
  });

  // SAFETY: what the RPC receives is a JSON body, so a sync without a revision is a body a broken
  // caller can send.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.setCode(NOW, { code: "ZENO", requestId: uuid() } as never),
    ),
  ).rejects.toThrow(/failed: revision/);
});

it("filters issues by status and counts every status", async () => {
  const created = [];

  for (let index = 0; index < 4; index++)
    created.push((await newIssue("ACME", `Issue ${index}`, NOW + index)).issue);

  await projectObject("ACME").updateIssue(NOW + 10, {
    number: created[0]?.number ?? 0,
    status: "needs you",
    by: "owner",
    comment: "Which column order do you want?",
    requestId: uuid(),
  });

  await projectObject("ACME").updateIssue(NOW + 11, {
    number: created[1]?.number ?? 0,
    status: "done",
    by: "owner",
    requestId: uuid(),
  });

  const needsYou = await projectObject("ACME").listIssues({ status: "needs you" });

  expect(needsYou.issues.map((issue) => issue.key)).toEqual(["ACME-1"]);
  expect(needsYou.counts).toEqual({ needsYou: 1, inReview: 2, done: 1, epics: 0 });
  expect(needsYou.nextAfter).toBeNull();

  const done = await projectObject("ACME").listIssues({ status: "done", limit: 100 });

  expect(done.issues.map((issue) => issue.key)).toEqual(["ACME-2"]);

  const all = await projectObject("ACME").listIssues();

  // `ACME-1` moved to `needs you` and `ACME-2` to `done` most recently, so both are above the
  // issues nobody touched since they were opened.
  expect(all.issues.map((issue) => issue.key)).toEqual(["ACME-2", "ACME-1", "ACME-4", "ACME-3"]);
});

it("moves an issue between statuses, recording who set it and when it was done", async () => {
  const { issue } = await newIssue("ACME", "Fix the export", NOW);

  const needsYou = await projectObject("ACME").updateIssue(NOW + 10, {
    number: issue.number,
    status: "needs you",
    by: "session-abc123",
    byTitle: "A session",
    comment: "Please confirm the column order.",
    requestId: uuid(),
  });

  expect(needsYou.issue).toMatchObject({
    status: "needs you",
    statusBy: "session-abc123",
    updatedAt: NOW + 10,
    doneAt: null,
  });
  expect(needsYou.comment).toEqual({
    id: 1,
    itemKind: "issue",
    itemNumber: issue.number,
    body: "Please confirm the column order.",
    author: "session-abc123",
    authorTitle: "A session",
    createdAt: NOW + 10,
  });

  // The comment the move required is in the thread, not just in the answer.
  expect(
    (await projectObject("ACME").getIssue({ number: issue.number })).comments.map(
      (comment) => comment.body,
    ),
  ).toEqual(["Please confirm the column order."]);

  const done = await projectObject("ACME").updateIssue(NOW + 20, {
    number: issue.number,
    status: "done",
    by: "owner",
    requestId: uuid(),
  });

  expect(done.issue).toMatchObject({ status: "done", statusBy: "owner", doneAt: NOW + 20 });
  expect(done.comment).toBeNull();

  const reopened = await projectObject("ACME").updateIssue(NOW + 30, {
    number: issue.number,
    status: "in review",
    by: "session-xyz789",
    requestId: uuid(),
  });

  expect(reopened.issue).toMatchObject({ status: "in review", statusBy: "session-xyz789" });
  expect(reopened.issue.doneAt).toBeNull();

  // A change that is not a status change leaves `status_by` and `done_at` alone.
  const retitled = await projectObject("ACME").updateIssue(NOW + 40, {
    number: issue.number,
    title: "Fix the export's last row",
    description: "The header is right; the body is short.",
    by: "owner",
    requestId: uuid(),
  });

  expect(retitled.issue).toMatchObject({
    title: "Fix the export's last row",
    description: "The header is right; the body is short.",
    status: "in review",
    statusBy: "session-xyz789",
    doneAt: null,
    updatedAt: NOW + 40,
  });

  // Back to `done`: the moment it arrived is recorded again, and `null` clears a description.
  const finished = await projectObject("ACME").updateIssue(NOW + 50, {
    number: issue.number,
    status: "done",
    description: null,
    by: "owner",
    requestId: uuid(),
  });

  expect(finished.issue).toMatchObject({ status: "done", doneAt: NOW + 50, description: null });
});

it("requires a non-empty comment to move an issue to needs you", async () => {
  const { issue } = await newIssue("ACME", "Who signs this off?", NOW);

  const move = (comment?: string) => {
    const body: Parameters<Projects["updateIssue"]>[1] = {
      number: issue.number,
      status: "needs you",
      by: "owner",
      requestId: uuid(),
    };

    return call(projectObjectName("ACME"), (object) =>
      object.updateIssue(NOW + 10, comment === undefined ? body : { ...body, comment }),
    );
  };

  // Without a comment the move is refused by field name, and the refusal writes nothing at all.
  await expect(move()).rejects.toThrow(/failed: comment/);
  await expect(move("")).rejects.toThrow(/failed: comment/);
  await expect(move("   ")).rejects.toThrow(/failed: comment/);

  // The only request row is the create's: a refused move writes nothing at all.
  expect(
    await inObject(projectObjectName("ACME"), (sql) => ({
      comments: count(sql, "comment"),
      requests: count(sql, "request"),
    })),
  ).toEqual({ comments: 0, requests: 1 });

  await expect(projectObject("ACME").getIssue({ number: issue.number })).resolves.toMatchObject({
    issue: { status: "in review", statusBy: null },
  });

  // The same status sent again while the issue is in it is not a move, so it needs no comment.
  await expect(
    projectObject("ACME").updateIssue(NOW + 20, {
      number: issue.number,
      status: "in review",
      title: "Who signs this off?",
      by: "owner",
      requestId: uuid(),
    }),
  ).resolves.toMatchObject({ issue: { status: "in review" }, comment: null });
});

it("stores the comment an issue or an epic is created with, in the same transaction", async () => {
  const requestId = uuid();

  const first = await projectObject("ACME").createIssue(NOW, {
    title: "With a comment",
    comment: "What needs doing",
    author: "owner",
    requestId,
  });

  // The comment is the issue's own first one, read back through the thread that a `get` serves.
  await expect(
    projectObject("ACME").getIssue({ number: first.issue.number }),
  ).resolves.toMatchObject({
    comments: [
      {
        id: expect.any(Number),
        itemKind: "issue",
        itemNumber: first.issue.number,
        body: "What needs doing",
        author: "owner",
        authorTitle: null,
        createdAt: NOW,
      },
    ],
  });

  // The answer names the comment it stored, which is how a caller knows this build understood the
  // field; an older object answers no comment and the caller finishes the job itself.
  expect(first.comment).toMatchObject({
    body: "What needs doing",
    itemKind: "issue",
    itemNumber: first.issue.number,
  });

  // A retry replays the recorded answer and writes no second comment, whatever it now says.
  await expect(
    projectObject("ACME").createIssue(LATER, {
      title: "Ignored on replay",
      comment: "Ignored on replay",
      author: "owner",
      requestId,
    }),
  ).resolves.toEqual(first);

  expect(
    (await projectObject("ACME").getIssue({ number: first.issue.number })).comments,
  ).toHaveLength(1);

  // An issue opened `needs you` needs the comment that says what needs doing: the refusal is the
  // update path's own words, and nothing is written at all (no issue, no comment, no request row,
  // and the shared number sequence does not move).
  const written = () =>
    inObject(projectObjectName("ACME"), (sql) => ({
      issues: count(sql, "issue"),
      comments: count(sql, "comment"),
      requests: count(sql, "request"),
      sequence: sql
        .exec<{ value: number }>("SELECT value FROM seq WHERE name = 'item'")
        .toArray()[0]?.value,
    }));

  const before = await written();

  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.createIssue(NOW, {
        title: "Needs the owner",
        status: "needs you",
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(
    "(failed: comment): creating a `needs you` issue needs a comment in the same call",
  );
  expect(await written()).toEqual(before);

  // The same create with the comment succeeds, and the issue and its comment arrive together.
  const needs = await projectObject("ACME").createIssue(NOW, {
    title: "Needs the owner",
    status: "needs you",
    comment: "Say what needs doing",
    author: "owner",
    requestId: uuid(),
  });

  await expect(
    projectObject("ACME").getIssue({ number: needs.issue.number }),
  ).resolves.toMatchObject({
    issue: { status: "needs you" },
    comments: [{ body: "Say what needs doing", author: "owner" }],
  });

  // A comment past the cap is refused by field name, and that refusal writes nothing either.
  const afterNeeds = await written();

  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.createIssue(NOW, {
        title: "Too much",
        comment: "x".repeat(20_001),
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/failed: comment/);
  expect(await written()).toEqual(afterNeeds);

  // An epic create keeps its comment exactly the same way.
  const epicRequest = uuid();

  const epic = await projectObject("ACME").createEpic(NOW, {
    title: "An epic with a plan",
    comment: "The plan",
    author: "owner",
    requestId: epicRequest,
  });

  await expect(projectObject("ACME").getEpic({ number: epic.epic.number })).resolves.toMatchObject({
    comments: [{ itemKind: "epic", itemNumber: epic.epic.number, body: "The plan" }],
  });

  await expect(
    projectObject("ACME").createEpic(LATER, {
      title: "Ignored on replay",
      comment: "Ignored on replay",
      author: "owner",
      requestId: epicRequest,
    }),
  ).resolves.toEqual(epic);

  expect((await projectObject("ACME").getEpic({ number: epic.epic.number })).comments).toHaveLength(
    1,
  );
});

it("treats a comment as activity even when no field changed, and a no-op as an answer", async () => {
  const { issue } = await newIssue("ACME", "Nothing to change", NOW);

  // An update that changes nothing answers the issue as it stands and still claims its request id.
  const requestId = uuid();

  const noop = await projectObject("ACME").updateIssue(LATER, {
    number: issue.number,
    by: "owner",
    requestId,
  });

  expect(noop).toEqual({ issue, comment: null });

  await expect(
    projectObject("ACME").updateIssue(LATER + 1, {
      number: issue.number,
      by: "someone else",
      requestId,
    }),
  ).resolves.toEqual(noop);

  expect((await projectObject("ACME").getIssue({ number: issue.number })).issue.updatedAt).toBe(
    NOW,
  );

  // A comment with no field change moves the issue up the list, because a comment is activity.
  const commented = await projectObject("ACME").updateIssue(NOW + 20, {
    number: issue.number,
    by: "owner",
    comment: "Still looking at this.",
    requestId: uuid(),
  });

  expect(commented.issue).toMatchObject({ title: issue.title, updatedAt: NOW + 20 });
  expect(commented.comment).toMatchObject({ body: "Still looking at this.", createdAt: NOW + 20 });
});

it("caps what a write may store and refuses ill-formed text by field name", async () => {
  const create = (fields: Partial<Parameters<Projects["createIssue"]>[1]>) =>
    call(projectObjectName("ACME"), (object) =>
      object.createIssue(NOW, {
        title: "An issue",
        author: "owner",
        requestId: uuid(),
        ...fields,
      }),
    );

  await expect(create({ title: "x".repeat(201) })).rejects.toThrow(/failed: title/);
  await expect(create({ title: "   " })).rejects.toThrow(/failed: title/);
  await expect(create({ description: "d".repeat(20_001) })).rejects.toThrow(/failed: description/);
  await expect(create({ author: "" })).rejects.toThrow(/failed: author/);
  await expect(create({ author: "a".repeat(129) })).rejects.toThrow(/failed: author/);
  await expect(create({ authorTitle: "t".repeat(201) })).rejects.toThrow(/failed: authorTitle/);
  // SAFETY: what the RPC receives is a JSON body, so a status the tracker does not have is one of
  // the values a broken caller can send, even though the type says otherwise.
  await expect(create({ status: "blocked" as never })).rejects.toThrow(/failed: status/);
  await expect(create({ epicNumber: 0 })).rejects.toThrow(/failed: epicNumber/);

  // A lone surrogate cannot survive SQLite's text binding, so it is refused rather than rewritten.
  // SAFETY: as above — an unpaired surrogate is a string a JSON body can carry.
  await expect(create({ title: "Follow up \ud83d" as never })).rejects.toThrow(/failed: title/);
  // SAFETY: as above — the same broken string in the description.
  await expect(create({ description: "\ud83d" as never })).rejects.toThrow(/failed: description/);

  // A well-formed emoji round-trips exactly: the answer, a replay and a read agree.
  const requestId = uuid();
  const title = "Follow up \ud83d\ude80";

  const created = await projectObject("ACME").createIssue(NOW, {
    title,
    author: "owner",
    requestId,
  });

  expect(created.issue.title).toBe(title);

  await expect(
    projectObject("ACME").createIssue(LATER, { title: "Ignored", author: "owner", requestId }),
  ).resolves.toEqual(created);
  await expect(
    projectObject("ACME").getIssue({ number: created.issue.number }),
  ).resolves.toMatchObject({ issue: { title } });

  // The comment caps: a body says something, and a comment past 20,000 characters is refused.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.addComment(NOW, {
        itemKind: "issue",
        itemNumber: created.issue.number,
        body: "b".repeat(20_001),
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/failed: body/);

  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.addComment(NOW, {
        itemKind: "issue",
        itemNumber: created.issue.number,
        body: "\ud83d",
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/failed: body/);

  // A page past the maximum is clamped; a page of zero is refused by field name.
  await expect(
    call(projectObjectName("ACME"), (object) => object.listIssues({ limit: 0 })),
  ).rejects.toThrow(/failed: limit/);

  await expect(projectObject("ACME").listIssues({ limit: 1_000 })).resolves.toMatchObject({
    issues: [{ key: "ACME-1" }],
  });

  // A field the call does not know is ignored, as a newer caller's extra field would be.
  const input = { title: "Extra field", author: "owner", requestId: uuid(), extra: true };

  // SAFETY: what the RPC actually receives is a JSON body, not a typed value.
  await expect(projectObject("ACME").createIssue(NOW, input as never)).resolves.toMatchObject({
    issue: { title: "Extra field" },
  });

  // SAFETY: as above — a title that is not a string is what a broken caller sends.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.createIssue(NOW, { title: 42 as never, author: "owner", requestId: uuid() }),
    ),
  ).rejects.toThrow(/failed: title/);

  // SAFETY: as above — no input at all, which is what a call with a missing body sends.
  await expect(
    call(projectObjectName("ACME"), (object) => object.createIssue(NOW, null as never)),
  ).rejects.toThrow(/failed: title, author, requestId/);
});

it("refuses an unknown issue number the same way from every method", async () => {
  await newIssue("ACME", "Only issue", NOW);

  await expect(
    call(projectObjectName("ACME"), (object) => object.getIssue({ number: 99 })),
  ).rejects.toThrow(/Issue `ACME-99` was not found/);

  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.updateIssue(NOW, { number: 99, title: "Ignored", by: "owner", requestId: uuid() }),
    ),
  ).rejects.toThrow(/Issue `ACME-99` was not found/);

  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.addComment(NOW, {
        itemKind: "issue",
        itemNumber: 99,
        body: "Ignored",
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/Issue `ACME-99` was not found/);

  // A missing issue leaves nothing behind, not even a claimed request id.
  expect(await inObject(projectObjectName("ACME"), (sql) => count(sql, "request"))).toBe(1);
});

it("refuses a comment on an epic that does not exist, and an item kind it does not know", async () => {
  const { issue } = await newIssue("ACME", "An issue", NOW);

  // An issue and an epic share one number sequence, so the kind the caller names decides which
  // item it meant; there is no epic 1 here, and the refusal says so rather than answering an issue.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.addComment(NOW, {
        itemKind: "epic",
        itemNumber: 1,
        body: "Not yet",
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/Epic `ACME-1` was not found/);

  // SAFETY: what the RPC receives is a JSON body, so an item kind the tracker has never had is a
  // value a broken caller can send.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.addComment(NOW, {
        itemKind: "pull" as never,
        itemNumber: issue.number,
        body: "Not a kind",
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/failed: itemKind/);

  expect(await inObject(projectObjectName("ACME"), (sql) => count(sql, "comment"))).toBe(0);
});

it("creates the general project once and keeps GEN reserved", async () => {
  await directory().setSettings({ enabled: true });

  const requestId = uuid();

  const first = await directory().ensureGeneralProject(NOW, {
    requestId,
    ownerSession: "session-1",
  });

  expect(first.project).toEqual({
    code: "GEN",
    title: "General",
    description: null,
    ownerSession: "session-1",
    isGeneral: true,
    createdAt: NOW,
    archivedAt: null,
    objectName: "project-GEN",
    counts: { needsYou: 0, inReview: 0, done: 0 },
  });

  // A second call — any request id, any time — answers the project that already exists.
  await expect(directory().ensureGeneralProject(LATER, { requestId: uuid() })).resolves.toEqual(
    first,
  );

  // The recorded answer is the one a replay of THAT request id gets, even spelled differently.
  await expect(
    directory().ensureGeneralProject(LATER, { requestId, ownerSession: "someone else" }),
  ).resolves.toEqual(first);

  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
  expect((await directory().listProjects()).projects.map((project) => project.code)).toEqual([
    "GEN",
  ]);

  // `GEN` is reserved, so no other call can claim it.
  await expect(
    call("projects", (object) =>
      object.createProject(NOW, { code: "GEN", title: "General", requestId: uuid() }),
    ),
  ).rejects.toThrow(/reserved project code/);

  await expect(
    call("projects", (object) =>
      object.createProject(NOW, { code: "gen", title: "General", requestId: uuid() }),
    ),
  ).rejects.toThrow(/reserved project code/);

  await expect(
    call("projects", (object) =>
      object.updateProject(NOW, { code: "GEN", title: "Mine", requestId: uuid() }),
    ),
  ).resolves.toMatchObject({ project: { code: "GEN", title: "Mine" } });

  // The general project's own object answers like any other project's.
  await expect(projectObject("GEN").describe()).resolves.toEqual({
    code: "GEN",
    schemaVersion: 4,
    codeRevision: 0,
    counts: { needsYou: 0, inReview: 0, done: 0, epics: 0 },
  });

  // Renamed away from `GEN`, it is still the project `ensureGeneralProject` answers: the alias
  // names the same object, so the call never mints a second general project.
  await directory().renameProjectCode(LATER + 1, {
    code: "GEN",
    newCode: "TEAM",
    requestId: uuid(),
  });

  await expect(
    directory().ensureGeneralProject(LATER + 2, { requestId: uuid() }),
  ).resolves.toMatchObject({
    // Renamed, still the general project: the object name is what says so.
    project: { code: "TEAM", objectName: "project-GEN", isGeneral: true },
  });
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
});

it("hides an archived project from the list and unarchives it back", async () => {
  await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme work",
    requestId: uuid(),
  });

  const archived = await directory().archiveProject(NOW + 5, {
    code: "acme",
    requestId: uuid(),
  });

  expect(archived.project).toMatchObject({ code: "ACME", archivedAt: NOW + 5 });

  // The list hides it by default — the same answer version 1 gave for every project it could
  // create, since nothing in version 1 could archive one — and shows it when asked.
  await expect(directory().listProjects()).resolves.toEqual({ projects: [], enabled: false });
  await expect(directory().listProjects({ includeArchived: true })).resolves.toEqual({
    projects: [archived.project],
    enabled: false,
  });

  // Archiving an archived project keeps the moment it happened.
  const again = await directory().archiveProject(NOW + 9, {
    code: "ACME",
    requestId: uuid(),
  });

  expect(again.project.archivedAt).toBe(NOW + 5);

  const restored = await directory().unarchiveProject(NOW + 10, {
    code: "ACME",
    requestId: uuid(),
  });

  expect(restored.project.archivedAt).toBeNull();
  await expect(directory().listProjects()).resolves.toEqual({
    enabled: false,
    projects: [restored.project],
  });

  // Unarchiving a project that is not archived is a no-op answer, not an error.
  await expect(
    directory().unarchiveProject(NOW + 11, { code: "ACME", requestId: uuid() }),
  ).resolves.toEqual(restored);

  // An unknown code, and a time that is not a clock, are refused.
  await expect(
    call("projects", (object) => object.archiveProject(NOW, { code: "NOPE", requestId: uuid() })),
  ).rejects.toThrow(/Project `NOPE` was not found/);

  await expect(
    call("projects", (object) => object.archiveProject(0, { code: "ACME", requestId: uuid() })),
  ).rejects.toThrow(/Expected the current time/);
});

it("renames a project's title, clears its description and refuses a reused request id", async () => {
  const created = await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme work",
    description: "The launch",
    requestId: uuid(),
  });

  const requestId = uuid();

  const renamed = await directory().updateProject(NOW + 5, {
    code: "acme",
    title: "Acme product",
    requestId,
  });

  expect(renamed.project).toEqual({
    code: "ACME",
    title: "Acme product",
    description: "The launch",
    ownerSession: null,
    isGeneral: false,
    createdAt: NOW,
    archivedAt: null,
    objectName: "project-ACME",
    counts: { needsYou: 0, inReview: 0, done: 0 },
  });

  // A retry answers what the first call wrote, whatever the body now says.
  await expect(
    directory().updateProject(NOW + 6, { code: "ACME", title: "Ignored", requestId }),
  ).resolves.toEqual(renamed);

  // `null` clears the description; a call that changes nothing answers the row as it stands.
  const cleared = await directory().updateProject(NOW + 7, {
    code: "ACME",
    description: null,
    requestId: uuid(),
  });

  expect(cleared.project.description).toBeNull();

  await expect(
    directory().updateProject(NOW + 8, {
      code: "ACME",
      title: "Acme product",
      requestId: uuid(),
    }),
  ).resolves.toEqual(cleared);

  // A request id already spent on another kind is refused.
  await expect(
    call("projects", (object) =>
      object.archiveProject(NOW, {
        code: "ACME",
        requestId: created.project ? requestId : requestId,
      }),
    ),
  ).rejects.toThrow(/already answered a `update-project`/);

  await expect(
    call("projects", (object) =>
      object.updateProject(NOW, { code: "NOPE", title: "Ignored", requestId: uuid() }),
    ),
  ).rejects.toThrow(/Project `NOPE` was not found/);

  await expect(
    call("projects", (object) =>
      object.updateProject(NOW, { code: "ACME", title: "t".repeat(201), requestId: uuid() }),
    ),
  ).rejects.toThrow(/failed: title/);
});

it("renames a project's code and keeps every old id resolving", async () => {
  const created = await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme work",
    requestId: uuid(),
  });

  expect(created.project.objectName).toBe("project-ACME");

  const first = await newIssue("ACME", "First issue", NOW);

  await newComment("ACME", first.issue.number, "Still here?", NOW + 1);

  await expect(directory().resolve({ code: "acme" })).resolves.toEqual({
    code: "ACME",
    objectName: "project-ACME",
    codeRevision: 0,
    archivedAt: null,
  });

  const requestId = uuid();

  const renamed = await directory().renameProjectCode(NOW + 10, {
    code: "ACME",
    newCode: "zeno",
    requestId,
  });

  expect(renamed.project).toEqual({
    code: "ZENO",
    title: "Acme work",
    description: null,
    ownerSession: null,
    isGeneral: false,
    createdAt: NOW,
    archivedAt: null,
    // The object is named after the code the project had when it was created, for good.
    objectName: "project-ACME",
    counts: { needsYou: 0, inReview: 1, done: 0 },
  });

  // The answer names the revision a sync must carry; the whole rename is one request, so a retry
  // answers the recorded row.
  expect(renamed.codeRevision).toBe(1);
  await expect(
    directory().renameProjectCode(NOW + 11, { code: "ZENO", newCode: "BETA", requestId }),
  ).resolves.toEqual(renamed);

  // Both codes resolve to the same object, and the current code is the new one.
  await expect(directory().resolve({ code: "ACME" })).resolves.toEqual({
    code: "ZENO",
    objectName: "project-ACME",
    codeRevision: 1,
    archivedAt: null,
  });
  await expect(directory().resolve({ code: "ZENO" })).resolves.toEqual({
    code: "ZENO",
    objectName: "project-ACME",
    codeRevision: 1,
    archivedAt: null,
  });
  await expect(call("projects", (object) => object.resolve({ code: "NOPE" }))).rejects.toThrow(
    /Project `NOPE` was not found/,
  );

  expect((await directory().listProjects()).projects.map((project) => project.code)).toEqual([
    "ZENO",
  ]);

  // A third project can take neither the new code nor the retired one.
  for (const code of ["ZENO", "ACME"])
    await expect(
      call("projects", (object) =>
        object.createProject(NOW, { code, title: "A third project", requestId: uuid() }),
      ),
    ).rejects.toThrow(/already exists|retired and cannot be reused/);

  // The project object still answers under the code its name gave it, and refuses a code it has
  // not been told about: the directory's rename never reaches into another object.
  await expect(projectObject("ACME").describe()).resolves.toMatchObject({ code: "ACME" });
  await expect(
    call(projectObjectName("ACME"), (object) => object.describe({ code: "ZENO" })),
  ).rejects.toThrow(/answers only for its own code/);

  // The second, idempotent call tells it the new code; a retry answers the same thing.
  const sync = uuid();

  await expect(
    projectObject("ACME").setCode(NOW + 12, { code: "zeno", revision: 1, requestId: sync }),
  ).resolves.toEqual({ code: "ZENO", revision: 1 });
  await expect(
    projectObject("ACME").setCode(NOW + 13, { code: "BETA", revision: 1, requestId: sync }),
  ).resolves.toEqual({ code: "ZENO", revision: 1 });

  await expect(projectObject("ACME").describe()).resolves.toMatchObject({
    code: "ZENO",
    schemaVersion: 4,
    codeRevision: 1,
  });
  await expect(projectObject("ACME").describe({ code: "ZENO" })).resolves.toMatchObject({
    code: "ZENO",
  });
  // Its name's code keeps working, so nothing is unreachable after a lost sync.
  await expect(projectObject("ACME").describe({ code: "ACME" })).resolves.toMatchObject({
    code: "ZENO",
  });

  // Numbers, comments and the sequence stay with the object; only the visible id moves.
  const thread = await projectObject("ACME").getIssue({ number: first.issue.number });

  expect(thread.issue).toMatchObject({ number: 1, code: "ZENO", key: "ZENO-1" });
  expect(thread.comments.map((comment) => comment.body)).toEqual(["Still here?"]);

  const next = await newIssue("ACME", "Opened after the rename", NOW + 20);

  expect(next.issue).toMatchObject({ number: 2, key: "ZENO-2" });

  expect(
    await inObject("projects", (sql) =>
      sql
        .exec<{ code: string; project_object: string }>(
          "SELECT code, project_object FROM code_alias ORDER BY code",
        )
        .toArray(),
    ),
  ).toEqual([{ code: "ACME", project_object: "project-ACME" }]);

  // Taking back its own retired code is allowed, and the alias flips to the code it left.
  const back = await directory().renameProjectCode(NOW + 30, {
    code: "ZENO",
    newCode: "ACME",
    requestId: uuid(),
  });

  expect(back.project).toMatchObject({ code: "ACME", objectName: "project-ACME" });
  await expect(directory().resolve({ code: "ZENO" })).resolves.toEqual({
    code: "ACME",
    objectName: "project-ACME",
    codeRevision: 2,
    archivedAt: null,
  });
  expect(
    await inObject("projects", (sql) =>
      sql.exec<{ code: string }>("SELECT code FROM code_alias").toArray(),
    ),
  ).toEqual([{ code: "ZENO" }]);
});

it("refuses a code rename that is reserved, taken or another project's retired code", async () => {
  await directory().createProject(NOW, { code: "ACME", title: "Acme work", requestId: uuid() });
  await directory().createProject(NOW, { code: "BETA", title: "Beta work", requestId: uuid() });

  const rename = (code: string, newCode: string) =>
    call("projects", (object) =>
      object.renameProjectCode(NOW, { code, newCode, requestId: uuid() }),
    );

  await expect(rename("ACME", "GEN")).rejects.toThrow(/reserved project code/);
  await expect(rename("ACME", "new")).rejects.toThrow(/reserved project code/);
  await expect(rename("ACME", "BETA")).rejects.toThrow(/already exists/);
  await expect(rename("GONE", "ZETA")).rejects.toThrow(/Project `GONE` was not found/);
  await expect(rename("ACME", "AB")).rejects.toThrow(/failed: newCode/);

  await directory().renameProjectCode(NOW + 5, {
    code: "ACME",
    newCode: "ZENO",
    requestId: uuid(),
  });

  // A retired code belongs to the project that left it: no other project may rename onto it.
  await expect(rename("BETA", "ACME")).rejects.toThrow(/retired by another project/);
  await expect(rename("BETA", "ZENO")).rejects.toThrow(/already exists/);

  // Renaming a project to the code it already has changes nothing.
  await expect(
    directory().renameProjectCode(NOW + 6, { code: "zeno", newCode: "ZENO", requestId: uuid() }),
  ).resolves.toMatchObject({ project: { code: "ZENO", objectName: "project-ACME" } });

  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(2);
});

it("refuses every new method on an object whose role does not serve it", async () => {
  // The directory serves the new directory calls and refuses the project ones.
  await expect(
    call("projects", (object) =>
      object.createIssue(NOW, { title: "x", author: "owner", requestId: uuid() }),
    ),
  ).rejects.toThrow(/is a project method/);
  await expect(call("projects", (object) => object.getIssue({ number: 1 }))).rejects.toThrow(
    /is a project method/,
  );
  await expect(call("projects", (object) => object.listIssues())).rejects.toThrow(
    /is a project method/,
  );
  await expect(
    call("projects", (object) =>
      object.updateIssue(NOW, { number: 1, title: "x", by: "owner", requestId: uuid() }),
    ),
  ).rejects.toThrow(/is a project method/);
  await expect(
    call("projects", (object) =>
      object.addComment(NOW, {
        itemKind: "issue",
        itemNumber: 1,
        body: "x",
        author: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/is a project method/);
  await expect(
    call("projects", (object) =>
      object.setCode(NOW, { code: "ZENO", revision: 1, requestId: uuid() }),
    ),
  ).rejects.toThrow(/is a project method/);

  // A project object refuses the new directory calls.
  const directoryCalls: ((object: Projects) => Promise<DirectoryAnswer>)[] = [
    (object: Projects) => object.listProjects({ includeArchived: true }),
    (object: Projects) => object.ensureGeneralProject(NOW, { requestId: uuid() }),
    (object: Projects) =>
      object.updateProject(NOW, { code: "ACME", title: "x", requestId: uuid() }),
    (object: Projects) => object.archiveProject(NOW, { code: "ACME", requestId: uuid() }),
    (object: Projects) => object.unarchiveProject(NOW, { code: "ACME", requestId: uuid() }),
    (object: Projects) =>
      object.renameProjectCode(NOW, { code: "ACME", newCode: "ZENO", requestId: uuid() }),
    (object: Projects) => object.resolve({ code: "ACME" }),
    (object: Projects) => object.settings(),
    (object: Projects) => object.setSettings({ enabled: true }),
  ];

  for (const run of directoryCalls)
    await expect(call(projectObjectName("ACME"), run)).rejects.toThrow(/is a directory method/);

  // An object with no name has no role, so every new method refuses before reading a body.
  const unnamed = env.PROJECTS.get(env.PROJECTS.newUniqueId());

  await expect(runInDurableObject(unnamed, (instance) => instance.listIssues())).rejects.toThrow(
    /Expected the object name/,
  );
  await expect(
    runInDurableObject(unnamed, (instance) =>
      instance.createIssue(NOW, { title: "x", author: "owner", requestId: uuid() }),
    ),
  ).rejects.toThrow(/Expected the object name/);
  await expect(
    runInDurableObject(unnamed, (instance) =>
      instance.ensureGeneralProject(NOW, { requestId: uuid() }),
    ),
  ).rejects.toThrow(/Expected the object name/);
  await expect(
    runInDurableObject(unnamed, (instance) => instance.resolve({ code: "ACME" })),
  ).rejects.toThrow(/Expected the object name/);

  // The role, and so the name, is settled before the clock: a wrong-role object refuses as that,
  // never as a bad time.
  await expect(
    call("projects", (object) =>
      object.createIssue(0, { title: "x", author: "owner", requestId: uuid() }),
    ),
  ).rejects.toThrow(/is a project method/);
});

it("upgrades a version 1 object in place and answers every new method", async () => {
  // An object created by the already-deployed version 1 code: its tables, a project row, a stored
  // answer that has no `objectName` (version 1 had no renames) and an issue row.
  const projectRequest = uuid();

  await runInDurableObject(env.PROJECTS.getByName("projects"), (_instance, state) => {
    versionOneSchema(state.storage.sql, "directory");

    state.storage.sql.exec(
      `INSERT INTO project (code, title, description, owner_session, created_at)
       VALUES ('ACME', 'Acme work', 'The launch', NULL, ?)`,
      NOW,
    );
    state.storage.sql.exec(
      "INSERT INTO request (request_key, kind, result, at) VALUES (?, 'create-project', ?, ?)",
      projectRequest,
      JSON.stringify({
        project: {
          code: "ACME",
          title: "Acme work",
          description: "The launch",
          ownerSession: null,
          createdAt: NOW,
          archivedAt: null,
        },
      }),
      NOW,
    );
  });

  await runInDurableObject(env.PROJECTS.getByName("project-ACME"), (_instance, state) => {
    versionOneSchema(state.storage.sql, "project");

    state.storage.sql.exec(`INSERT INTO seq (name, value) VALUES ('item', 1)`);
    state.storage.sql.exec(
      `INSERT INTO issue (number, title, description, status, author, created_at, updated_at)
       VALUES (1, 'Already here', NULL, 'in review', 'someone', ?, ?)`,
      NOW,
      NOW,
    );
  });

  // The directory upgrades on its first call from this code: the new column and table appear, the
  // version 1 answer replays with the meaning `objectName` had then, and the new calls work.
  await expect(directory().listProjects()).resolves.toEqual({
    enabled: false,
    projects: [
      {
        code: "ACME",
        title: "Acme work",
        description: "The launch",
        ownerSession: null,
        // A version 1 row has no such column; the record derives it from the code and object.
        isGeneral: false,
        createdAt: NOW,
        archivedAt: null,
        objectName: "project-ACME",
      },
    ],
  });

  await expect(
    directory().createProject(NOW, { code: "ACME", title: "Ignored", requestId: projectRequest }),
  ).resolves.toEqual({
    project: {
      code: "ACME",
      title: "Acme work",
      description: "The launch",
      ownerSession: null,
      isGeneral: false,
      createdAt: NOW,
      archivedAt: null,
      objectName: "project-ACME",
    },
  });

  await expect(directory().resolve({ code: "ACME" })).resolves.toEqual({
    code: "ACME",
    objectName: "project-ACME",
    codeRevision: 0,
    archivedAt: null,
  });

  await expect(
    directory().archiveProject(NOW + 1, { code: "ACME", requestId: uuid() }),
  ).resolves.toMatchObject({ project: { archivedAt: NOW + 1 } });

  await expect(directory().listProjects({ includeArchived: true })).resolves.toMatchObject({
    projects: [{ code: "ACME" }],
  });

  await directory().setSettings({ enabled: true });

  await expect(
    directory().ensureGeneralProject(NOW + 2, { requestId: uuid() }),
  ).resolves.toMatchObject({ project: { code: "GEN" } });

  // The project object upgrades too: its old issue is readable, its sequence continues from the
  // old value, and the new write path works on the same tables.
  await expect(projectObject("ACME").getIssue({ number: 1 })).resolves.toEqual({
    issue: {
      number: 1,
      code: "ACME",
      key: "ACME-1",
      epicNumber: null,
      sessionId: null,
      title: "Already here",
      description: null,
      status: "in review",
      statusBy: null,
      author: "someone",
      authorTitle: null,
      createdAt: NOW,
      updatedAt: NOW,
      doneAt: null,
    },
    comments: [],
    pulls: [],
    nextAfter: null,
  });

  await expect(projectObject("ACME").describe()).resolves.toEqual({
    code: "ACME",
    schemaVersion: 4,
    codeRevision: 0,
    counts: { needsYou: 0, inReview: 1, done: 0, epics: 0 },
  });

  const created = await newIssue("ACME", "Opened after the upgrade", LATER);

  expect(created.issue.number).toBe(2);

  await expect(
    newComment("ACME", created.issue.number, "A comment", LATER + 1),
  ).resolves.toMatchObject({ comment: { id: 1, body: "A comment" } });

  // Both objects record version 3, the directory has the columns the upgrades added, and they are
  // the only schema difference: nothing version 1 wrote was renamed, repurposed or dropped.
  expect(
    await inObject("projects", (sql) => ({
      version: sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
        .toArray()[0]?.value,
      versions: count(sql, "meta"),
      columns: sql
        .exec<{ name: string }>("PRAGMA table_info(project)")
        .toArray()
        .map((row) => row.name)
        .sort(),
      tables: sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => row.name)
        .sort(),
    })),
  ).toEqual({
    version: "4",
    versions: 2,
    columns: [
      "archived_at",
      "code",
      "code_revision",
      "counts_at",
      "counts_done",
      "counts_in_review",
      "counts_needs_you",
      "created_at",
      "description",
      "object_name",
      "owner_session",
      "title",
    ],
    tables: ["code_alias", "member", "meta", "project", "request"],
  });

  // A second initialisation (every object evicted, then a call) finds the upgrade in place and
  // changes nothing: the added column is not added twice.
  await abortAllDurableObjects();

  await expect(directory().listProjects({ includeArchived: true })).resolves.toMatchObject({
    projects: [{ code: "ACME" }, { code: "GEN" }],
  });

  expect(
    await inObject("projects", (sql) =>
      sql
        .exec<{ name: string }>("PRAGMA table_info(project)")
        .toArray()
        .filter((row) => row.name === "object_name"),
    ),
  ).toHaveLength(1);

  await expect(projectObject("ACME").describe()).resolves.toMatchObject({ schemaVersion: 4 });
});
