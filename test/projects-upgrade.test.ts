import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { projectObjectName } from "../src/projects";
import { headers, signIn } from "./session";

const NOW = 1_700_000_000_000;

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName("projects");

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

function seedDirectory(version: "1" | "2" | "none") {
  return runInDurableObject(directory(), (_instance, state) => {
    const sql = state.storage.sql;

    sql.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);

    sql.exec("INSERT INTO meta (key, value) VALUES ('enabled', 'false')");

    if (version !== "none")
      sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', ?)", version);

    sql.exec(`CREATE TABLE project (
      code TEXT PRIMARY KEY COLLATE NOCASE,
      title TEXT NOT NULL,
      description TEXT,
      owner_session TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
      ${version === "1" || version === "none" ? "" : ", object_name TEXT, code_revision INTEGER NOT NULL DEFAULT 0"}
    )`);

    sql.exec(`CREATE TABLE member (
      public_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      via TEXT,
      at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE TABLE request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);

    if (version !== "1" && version !== "none")
      sql.exec(`CREATE TABLE code_alias (
        code TEXT PRIMARY KEY COLLATE NOCASE,
        project_object TEXT NOT NULL,
        retired_at INTEGER NOT NULL
      )`);

    sql.exec(
      "INSERT INTO project (code, title, description, owner_session, created_at, archived_at) VALUES ('ACME', 'Acme work', NULL, NULL, ?, NULL)",
      NOW,
    );
    sql.exec(
      "INSERT INTO project (code, title, description, owner_session, created_at, archived_at) VALUES ('OLD', 'Old work', NULL, NULL, ?, ?)",
      NOW,
      NOW + 1,
    );
    sql.exec(
      "INSERT INTO project (code, title, description, owner_session, created_at, archived_at) VALUES ('GEN', 'General', NULL, NULL, ?, NULL)",
      NOW,
    );
    sql.exec(
      "INSERT INTO member (public_id, project, via, at) VALUES ('member-1', 'ACME', 'owner', ?)",
      NOW,
    );
  });
}

function seedProject(code: string) {
  return runInDurableObject(projectObject(code), (_instance, state) => {
    const sql = state.storage.sql;

    sql.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);

    sql.exec("INSERT INTO meta (key, value) VALUES ('enabled', 'false')");
    sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '1')");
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
    sql.exec("CREATE INDEX comment_item ON comment (item_kind, item_number, id)");
    sql.exec(`CREATE TABLE request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);

    sql.exec(
      `INSERT INTO issue (number, epic_number, title, description, status, status_by, author,
        author_title, created_at, updated_at, done_at)
       VALUES (1, NULL, 'Older issue', 'From before', 'needs you', NULL, 'owner', NULL, ?, ?, NULL)`,
      NOW,
      NOW,
    );
    sql.exec(
      `INSERT INTO comment (item_kind, item_number, body, author, author_title, created_at)
       VALUES ('issue', 1, 'Older comment', 'owner', NULL, ?)`,
      NOW,
    );
  });
}

beforeEach(signIn);

afterEach(() => vi.restoreAllMocks());

for (const version of ["2", "1", "none"] as const)
  it(`answers every read and write over a directory seeded at version ${version}`, async () => {
    await seedDirectory(version);

    const settings = await SELF.fetch("https://worker/api/settings/projects", { headers });

    expect(settings.status).toBe(200);
    await expect(settings.json()).resolves.toMatchObject({ enabled: false });

    await directory().setSettings({ enabled: true });

    const direct = await directory().listProjects({ includeArchived: true });

    expect(direct.projects.every((project) => project.counts === undefined)).toBe(true);

    const listed = await SELF.fetch("https://worker/api/projects?archived=1", { headers });

    expect(listed.status).toBe(200);

    // SAFETY: the route answers the projects its own `ProjectsAnswer` schema decodes, and an old
    // row's counts field is absent when unknown.
    const body = (await listed.json()) as {
      projects: { code: string; archived: boolean; counts?: unknown }[];
    };

    expect(body.projects.map((project) => [project.code, project.archived])).toEqual([
      ["ACME", false],
      ["GEN", false],
      ["OLD", true],
    ]);
    expect(body.projects).toHaveLength(3);

    await expect(
      directory().createProject(NOW, { code: "WORK", title: "New work", requestId: uuid() }),
    ).resolves.toMatchObject({ project: { code: "WORK" } });

    await expect(
      directory().renameProjectCode(NOW, {
        code: "ACME",
        newCode: "ACMEB",
        requestId: uuid(),
      }),
    ).resolves.toMatchObject({ project: { code: "ACMEB" } });

    await expect(
      directory().archiveProject(NOW, { code: "OLD", requestId: uuid() }),
    ).resolves.toMatchObject({ project: { code: "OLD" } });

    const repaired = await SELF.fetch("https://worker/api/projects", { headers });

    expect(repaired.status).toBe(200);

    // SAFETY: the same route after repair, whose projects carry the counts it just recorded.
    const counts = (await repaired.json()) as {
      projects: { code: string; counts?: { needsYou: number } }[];
    };

    expect(counts.projects.find((project) => project.code === "ACMEB")?.counts).toEqual({
      needsYou: 0,
      inReview: 0,
      done: 0,
    });

    const feed = await SELF.fetch("https://worker/api/projects/events", { headers });

    expect(feed.status).toBe(426);
  });

it("reads, patches, comments and links an issue in a project object seeded at version 1", async () => {
                                                                                                   
  await directory().createProject(NOW, { code: "ACME", title: "Acme work", requestId: uuid() });
  await seedProject("ACME");

  const object = projectObject("ACME");

  await expect(object.listIssues({})).resolves.toMatchObject({
    issues: [{ number: 1, title: "Older issue", status: "needs you" }],
  });
                                                                              
  await expect(
    object.updateIssue(NOW + 1, { number: 1, status: "in review", by: "owner", requestId: uuid() }),
  ).resolves.toMatchObject({ issue: { number: 1, status: "in review" } });

  await expect(
    object.addComment(NOW + 2, {
      itemKind: "issue",
      itemNumber: 1,
      body: "Newer comment",
      author: "owner",
      requestId: uuid(),
    }),
  ).resolves.toMatchObject({ comment: { body: "Newer comment" } });

  await expect(
    object.linkPull(NOW + 3, {
      number: 1,
      repository: "rozenmd/dolly",
      pullNumber: 7,
      requestId: uuid(),
    }),
  ).resolves.toMatchObject({ pulls: [{ repository: "rozenmd/dolly", number: 7 }] });

  await expect(
    object.createEpic(NOW + 4, { title: "An epic", author: "owner", requestId: uuid() }),
  ).resolves.toMatchObject({ epic: { title: "An epic" } });

  await expect(object.getIssue({ number: 1 })).resolves.toMatchObject({
    issue: { status: "in review" },
    comments: [{ body: "Older comment" }, { body: "Newer comment" }],
    pulls: [{ repository: "rozenmd/dolly", number: 7 }],
  });
});
