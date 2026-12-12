import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import { GENERAL_BOOTSTRAP_REQUEST, projectObjectName, type Projects } from "../src/projects";
import { mintObjectSessionId, mintPublicId } from "../src/session-id";

/**
 * The projects objects (src/projects.ts), against real Durable Objects and real SQLite storage: a
 * directory named `projects` and one object per project named `project-<CODE>`.
 *
 * Nothing calls the class from the Worker yet, so these tests are the only proof that its schema,
 * its naming and its answers work; test/storage.ts resets this namespace between tests.
 *
 * Successful calls go through the RPC stub, as a caller will. A refusal is asserted on the object
 * itself (`call`), because this runtime also reports every error thrown across RPC as an uncaught
 * exception of its own, which would flood the log with errors the test already expected.
 */

const NOW = 1_700_000_000_000;

const directory = () => env.PROJECTS.getByName("projects");

beforeEach(async () => {
  // These are the directory's own low-level behaviours; the default-on route behaviour is covered
  // in test/projects-default-on.test.ts, so keep this file's switch explicitly off.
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

const ZERO_COUNTS = { needsYou: 0, inReview: 0, done: 0, epics: 0 };

it("creates the schema once and survives a second initialisation", async () => {
  await expect(directory().listProjects()).resolves.toEqual({ projects: [], enabled: false });

  const schema = () =>
    inObject("projects", (sql) => ({
      version: sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
        .toArray()[0]?.value,
      versions: count(sql, "meta"),
      tables: sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => row.name)
        .sort(),
      projects: count(sql, "project"),
    }));

  expect(await schema()).toEqual({
    version: "4",
    versions: 2,
    tables: ["code_alias", "member", "meta", "project", "request"],
    projects: 0,
  });

  // Evict every object, then write: a second initialisation finds its schema in place and adds
  // nothing to it.
  await abortAllDurableObjects();

  await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme work",
    requestId: crypto.randomUUID(),
  });

  expect(await schema()).toEqual({
    version: "4",
    versions: 2,
    tables: ["code_alias", "member", "meta", "project", "request"],
    projects: 1,
  });
});

it("decides each object's role from its name, and refuses a name it does not use", async () => {
  // The directory answers directory methods.
  await expect(directory().listProjects()).resolves.toEqual({ projects: [], enabled: false });

  // A project object answers project methods.
  await expect(projectObject("ACME").describe()).resolves.toEqual({
    code: "ACME",
    schemaVersion: 4,
    codeRevision: 0,
    counts: ZERO_COUNTS,
  });

  // A method the object's role does not serve is refused.
  await expect(call("projects", (object) => object.describe())).rejects.toThrow(
    /is a project method/,
  );
  await expect(call(projectObjectName("ACME"), (object) => object.listProjects())).rejects.toThrow(
    /is a directory method/,
  );
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.createProject(NOW, {
        code: "ACME",
        title: "Acme work",
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/is a directory method/);

  // The role and the name are settled before any input, the clock included: a wrong-role object
  // refuses as that, never as a bad time, while a valid role still validates its clock.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.createProject(0, {
        code: "ACME",
        title: "Acme work",
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/is a directory method/);
  await expect(
    call("projects", (object) =>
      object.createProject(0, {
        code: "ACME",
        title: "Acme work",
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/Expected the current time/);

  // Any other name is refused by every method, before storage is touched.
  for (const name of [
    "",
    "nonsense",
    "projects-ACME",
    "project-acme",
    "project-AB",
    "project-ABCDEFG",
    "project-ACME-2",
  ]) {
    await expect(call(name, (object) => object.listProjects())).rejects.toThrow(
      /Expected the object name/,
    );
    await expect(call(name, (object) => object.describe())).rejects.toThrow(
      /Expected the object name/,
    );
    await expect(
      call(name, (object) =>
        object.createProject(NOW, {
          code: "ACME",
          title: "Acme work",
          requestId: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow(/Expected the object name/);
  }
});

it("refuses every method on an object with no name", async () => {
  // `newUniqueId()` names nothing: an object reached that way has no role, so every method refuses
  // before it reads a body or a clock.
  const object = env.PROJECTS.get(env.PROJECTS.newUniqueId());

  await expect(runInDurableObject(object, (instance) => instance.listProjects())).rejects.toThrow(
    /Expected the object name/,
  );
  await expect(runInDurableObject(object, (instance) => instance.describe())).rejects.toThrow(
    /Expected the object name/,
  );
  await expect(
    runInDurableObject(object, (instance) =>
      instance.createProject(0, {
        code: "ACME",
        title: "Acme work",
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/Expected the object name/);
});

it("describes a fresh project object with zero counts", async () => {
  await expect(projectObject("ZERO").describe()).resolves.toEqual({
    code: "ZERO",
    schemaVersion: 4,
    codeRevision: 0,
    counts: ZERO_COUNTS,
  });
});

it("claims a code once, and answers a repeated requestId with the same answer", async () => {
  const requestId = crypto.randomUUID();
  const owner = mintPublicId();

  const first = await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme work",
    description: "The launch",
    ownerSession: owner,
    requestId,
  });

  expect(first).toEqual({
    project: {
      code: "ACME",
      title: "Acme work",
      description: "The launch",
      ownerSession: owner,
      isGeneral: false,
      createdAt: NOW,
      archivedAt: null,
      objectName: "project-ACME",
      counts: { needsYou: 0, inReview: 0, done: 0 },
    },
  });

  // The same request id returns the recorded answer, even when the input is spelled differently:
  // a retry never creates a second project or rewrites the first.
  await expect(
    directory().createProject(NOW + 1, {
      code: "acme",
      title: "A different title",
      requestId,
    }),
  ).resolves.toEqual(first);

  await expect(directory().listProjects()).resolves.toEqual({
    projects: [first.project],
    enabled: false,
  });

  expect(
    await inObject("projects", (sql) => ({
      projects: count(sql, "project"),
      requests: count(sql, "request"),
    })),
  ).toEqual({ projects: 1, requests: 1 });
});

it("keeps today's caps on the write path and reads a stored answer without them", async () => {
  // Today's caps are the write path's: past them is refused by field name.
  await expect(
    call("projects", (object) =>
      object.createProject(NOW, {
        code: "ACME",
        title: "x".repeat(201),
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/failed: title/);

  await expect(
    call("projects", (object) =>
      object.createProject(NOW, {
        code: "ACME",
        title: "Acme work",
        description: "x".repeat(4_001),
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/failed: description/);

  // A stored answer is read back permissively: a later version that widens a cap writes an answer
  // this code must still replay, not refuse as invalid.
  const requestId = crypto.randomUUID();
  const title = "x".repeat(500);
  const description = "d".repeat(5_000);
  const ownerSession = "s".repeat(300);

  await inObject("projects", (sql) => {
    sql.exec(
      `INSERT INTO project (code, title, description, owner_session, created_at)
       VALUES ('ACME', ?, ?, ?, ?)`,
      title,
      description,
      ownerSession,
      NOW,
    );

    sql.exec(
      "INSERT INTO request (request_key, kind, result, at) VALUES (?, 'create-project', ?, ?)",
      requestId,
      JSON.stringify({
        project: {
          code: "ACME",
          title,
          description,
          ownerSession,
          createdAt: NOW,
          archivedAt: null,
        },
      }),
      NOW,
    );
  });

  await expect(
    directory().createProject(NOW, { code: "OTHER", title: "Ignored", requestId }),
  ).resolves.toEqual({
    project: {
      code: "ACME",
      title,
      description,
      ownerSession,
      isGeneral: false,
      createdAt: NOW,
      archivedAt: null,
      objectName: "project-ACME",
    },
  });
});

it("upper-cases a code and refuses one another project already holds", async () => {
  await directory().createProject(NOW, {
    code: "acme",
    title: "Acme work",
    requestId: crypto.randomUUID(),
  });

  const stored = await directory().listProjects();

  expect(stored.projects.map((project) => project.code)).toEqual(["ACME"]);

  for (const code of ["ACME", "acme", "AcMe"])
    await expect(
      call("projects", (object) =>
        object.createProject(NOW, {
          code,
          title: "Another project",
          requestId: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow(/already exists/);

  // The column's own collation is case-insensitive too: even a direct write cannot add `acme`
  // beside `ACME`.
  await expect(
    inObject("projects", (sql) =>
      sql.exec("INSERT INTO project (code, title, created_at) VALUES ('acme', 'Direct', ?)", NOW),
    ),
  ).rejects.toThrow(/UNIQUE constraint failed/);

  expect(await directory().listProjects()).toMatchObject({ projects: [{ code: "ACME" }] });
});

it("refuses codes that are not 3 to 6 letters, or are reserved", async () => {
  for (const code of ["AB", "ABCDEFG", "AB1", "1AB", "AB C", "ACME!"])
    await expect(
      call("projects", (object) =>
        object.createProject(NOW, {
          code,
          title: "Bad code",
          requestId: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow(/failed: code/);

  // Reserved codes are refused whatever their case, after upper-casing.
  for (const code of ["ALL", "NEW", "API", "all", "new", "api"])
    await expect(
      call("projects", (object) =>
        object.createProject(NOW, {
          code,
          title: "Reserved code",
          requestId: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow(/reserved project code/);

  // A refused claim leaves nothing behind: no project row and no request row.
  await expect(directory().listProjects()).resolves.toEqual({ projects: [], enabled: false });
  expect(await inObject("projects", (sql) => count(sql, "request"))).toBe(0);
});

it("refuses a project call that names another code", async () => {
  // The object's name is its identity: a code passed to the call never decides which project
  // answers, so a caller that names another project is talking to the wrong object.
  await expect(
    call(projectObjectName("ACME"), (object) => object.describe({ code: "OTHER" })),
  ).rejects.toThrow(/answers only for its own code/);

  // The same code in another case is the same project.
  await expect(projectObject("ACME").describe({ code: "acme" })).resolves.toMatchObject({
    code: "ACME",
  });
});

it("ignores an unknown input field and refuses one of the wrong type", async () => {
  const input = { code: "ACME", title: "Acme work", requestId: crypto.randomUUID() };

  // SAFETY: what the RPC actually receives is a JSON body, not a typed value; an extra field is
  // exactly what a newer caller would send, and the object must ignore it rather than refuse it.
  const withExtra = { ...input, extra: true } as never;

  await expect(directory().createProject(NOW, withExtra)).resolves.toEqual({
    project: {
      code: "ACME",
      title: "Acme work",
      description: null,
      ownerSession: null,
      isGeneral: false,
      createdAt: NOW,
      archivedAt: null,
      objectName: "project-ACME",
      counts: { needsYou: 0, inReview: 0, done: 0 },
    },
  });

  // SAFETY: as above — a title that is not a string is what a broken caller sends, and the schema
  // must refuse it by field name.
  const wrongTitle = { ...input, title: 42, requestId: crypto.randomUUID() } as never;

  await expect(call("projects", (object) => object.createProject(NOW, wrongTitle))).rejects.toThrow(
    /failed: title/,
  );

  // SAFETY: as above — a create call with no requestId at all.
  const noRequest = { code: "ACME", title: "Acme work" } as never;

  await expect(call("projects", (object) => object.createProject(NOW, noRequest))).rejects.toThrow(
    /failed: requestId/,
  );

  // SAFETY: as above — a code that is not a string at all.
  const wrongCode = { ...input, code: 12, requestId: crypto.randomUUID() } as never;

  await expect(call("projects", (object) => object.createProject(NOW, wrongCode))).rejects.toThrow(
    /failed: code/,
  );

  // SAFETY: as above — no input at all, which is what a call with a missing body sends. The refusal
  // names the fields a create needs instead of failing on the missing object itself.
  await expect(
    call("projects", (object) => object.createProject(NOW, null as never)),
  ).rejects.toThrow(/failed: code, title, requestId/);

  // SAFETY: as above — describe's optional input, sent as no object at all.
  await expect(
    call(projectObjectName("ACME"), (object) => object.describe(null as never)),
  ).rejects.toThrow(/Expected \{ code\?: 3 to 6 letters A-Z \}/);
});

it("refuses text storage would change, and keeps well-formed text exactly", async () => {
  // A lone surrogate cannot survive SQLite's text binding: it is stored as U+FFFD, so the answer a
  // create returned would disagree with every later read of the same project. It is refused.
  // SAFETY: what the RPC receives is a JSON body, and an unpaired surrogate is one of the strings a
  // body can carry even though no caller should send one.
  const loneSurrogate = {
    code: "ACME",
    title: "Follow up \ud83d",
    requestId: crypto.randomUUID(),
  } as never;

  await expect(
    call("projects", (object) => object.createProject(NOW, loneSurrogate)),
  ).rejects.toThrow(/failed: title/);

  // A well-formed emoji round-trips exactly: the create answer, a replay and the list agree.
  const requestId = crypto.randomUUID();
  const title = "Follow up \ud83d\ude80";

  const created = await directory().createProject(NOW, { code: "ACME", title, requestId });

  expect(created.project.title).toBe(title);
  await expect(
    directory().createProject(NOW, { code: "ACME", title: "Ignored on replay", requestId }),
  ).resolves.toEqual(created);
  await expect(directory().listProjects()).resolves.toMatchObject({ projects: [{ title }] });
});

it("rejects an issue status the tracker does not have, and counts the three it does", async () => {
  await projectObject("ACME").describe();

  const issue = (number: number, status: string) =>
    inObject(projectObjectName("ACME"), (sql) =>
      sql.exec(
        `INSERT INTO issue (number, title, status, author, created_at, updated_at)
         VALUES (?, 'An issue', ?, 'someone', ?, ?)`,
        number,
        status,
        NOW,
        NOW,
      ),
    );

  const epic = (number: number) =>
    inObject(projectObjectName("ACME"), (sql) =>
      sql.exec(
        `INSERT INTO epic (number, title, author, created_at, updated_at)
         VALUES (?, 'An epic', 'someone', ?, ?)`,
        number,
        NOW,
        NOW,
      ),
    );

  // The table itself is the authority on status: a fourth one is a schema change, not a value.
  for (const status of ["blocked", "in progress", "Done", ""])
    await expect(issue(1, status)).rejects.toThrow(/CHECK constraint failed/);

  await issue(1, "needs you");
  await issue(2, "in review");
  await issue(3, "done");
  await epic(4);
  await epic(5);

  await expect(projectObject("ACME").describe()).resolves.toEqual({
    code: "ACME",
    schemaVersion: 4,
    codeRevision: 0,
    counts: { needsYou: 1, inReview: 1, done: 1, epics: 2 },
  });
});

it("sets, moves and clears a project's owner session, and refuses one it cannot own", async () => {
  const owner = mintPublicId();
  const legacy = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const objectHosted = mintObjectSessionId();

  await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme",
    requestId: crypto.randomUUID(),
  });
  await directory().createProject(NOW, {
    code: "BETA",
    title: "Beta",
    requestId: crypto.randomUUID(),
  });

  // A code that names nothing is the same "not found" every write answers with.
  await expect(
    call("projects", (object) =>
      object.setProjectOwner(NOW, {
        code: "GONE",
        session: owner,
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/Project `GONE` was not found/);

  // Only a canonical public id is an id a session's stored identity can have: a local-looking
  // string, a decimal, a wrong length, the object name and empty text are all refused by field.
  for (const bad of [
    "",
    "session-1",
    "123456789012",
    "abcdefghijklm",
    `session-${owner}`,
    "not a session",
  ])
    await expect(
      call("projects", (object) =>
        object.setProjectOwner(NOW, {
          code: "ACME",
          session: bad,
          requestId: crypto.randomUUID(),
        }),
      ),
      bad,
    ).rejects.toThrow(/failed: session/);

  // The same id in another case names the same session, and is stored in the canonical form: the
  // one `issuesAccess` compares byte for byte with the id a session object records.
  await expect(
    directory().setProjectOwner(NOW, {
      code: "ACME",
      session: legacy.toUpperCase(),
      requestId: crypto.randomUUID(),
    }),
  ).resolves.toMatchObject({ project: { ownerSession: legacy } });

  // GEN is every session's fallback, so it cannot be given an owner at all.
  await directory().ensureGeneralProject(NOW, {
    requestId: GENERAL_BOOTSTRAP_REQUEST,
    bootstrap: true,
  });
  await expect(
    call("projects", (object) =>
      object.setProjectOwner(NOW, {
        code: "GEN",
        session: owner,
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/The general project cannot have an owner/);

  // An archived project takes no new owner, but it lets one go: a session may own only one
  // project, so refusing to clear would strand it on a project nobody lists.
  await directory().setProjectOwner(NOW, {
    code: "BETA",
    session: objectHosted,
    requestId: crypto.randomUUID(),
  });
  await directory().archiveProject(NOW, { code: "BETA", requestId: crypto.randomUUID() });
  await expect(
    call("projects", (object) =>
      object.setProjectOwner(NOW, {
        code: "BETA",
        session: owner,
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/Project `BETA` is archived; unarchive it first/);
  await expect(
    directory().setProjectOwner(NOW, {
      code: "BETA",
      session: null,
      requestId: crypto.randomUUID(),
    }),
  ).resolves.toMatchObject({ project: { code: "BETA", ownerSession: null } });
  expect((await directory().listProjects({ includeArchived: true })).projects).toMatchObject([
    { code: "ACME", ownerSession: legacy },
    { code: "BETA", ownerSession: null },
    { code: "GEN", ownerSession: null },
  ]);

  // One project per session, the same refusal a create makes: the owner of ACME cannot also own
  // BETA (the archived state is what refuses this one first, so unarchive it).
  await directory().unarchiveProject(NOW, { code: "BETA", requestId: crypto.randomUUID() });
  await expect(
    call("projects", (object) =>
      object.setProjectOwner(NOW, {
        code: "BETA",
        session: legacy,
        requestId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow(/Session `aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee` already owns project `ACME`/);

  // Changing and clearing are allowed: it is the signed-in owner's call, not a session's.
  await expect(
    directory().setProjectOwner(NOW, {
      code: "BETA",
      session: objectHosted,
      requestId: crypto.randomUUID(),
    }),
  ).resolves.toMatchObject({ project: { code: "BETA", ownerSession: objectHosted } });

  await expect(
    directory().setProjectOwner(NOW, {
      code: "BETA",
      session: null,
      requestId: crypto.randomUUID(),
    }),
  ).resolves.toMatchObject({ project: { code: "BETA", ownerSession: null } });

  // Setting the owner the project already has is a no-op success, and the request id replays it
  // even when the retry names another owner: one request id, one answer.
  const held = crypto.randomUUID();

  const settled = await directory().setProjectOwner(NOW, {
    code: "ACME",
    session: owner,
    requestId: held,
  });

  await expect(
    directory().setProjectOwner(NOW + 1, { code: "ACME", session: owner, requestId: held }),
  ).resolves.toEqual(settled);
  await expect(
    directory().setProjectOwner(NOW + 2, { code: "BETA", session: owner, requestId: held }),
  ).resolves.toEqual(settled);

  // A write that changes nothing claims its id and writes no second answer: the same owner again is
  // one project row, and no member row was ever written (member rows are a write call's, not this).
  expect(await inObject("projects", (sql) => count(sql, "member"))).toBe(0);
  expect(await inObject("projects", (sql) => count(sql, "code_alias"))).toBe(0);

  // The decisive effect: the session's `issues` tool resolves through the OWNER path now, and an
  // owner with no project of its own still resolves to GEN.
  await directory().setSettings({ enabled: true });

  await expect(
    directory().issuesAccess({ actor: owner, ancestors: [], write: false }),
  ).resolves.toEqual({ enabled: true, code: "ACME", objectName: "project-ACME" });
  await expect(
    directory().issuesAccess({ actor: mintPublicId(), ancestors: [], write: false }),
  ).resolves.toMatchObject({ enabled: true, code: "GEN" });

  // Clearing it puts the same session back on GEN.
  await directory().setProjectOwner(NOW, {
    code: "ACME",
    session: null,
    requestId: crypto.randomUUID(),
  });
  await expect(
    directory().issuesAccess({ actor: owner, ancestors: [], write: false }),
  ).resolves.toMatchObject({ enabled: true, code: "GEN" });
});

it("stops a cleared or moved owner resolving there, and leaves what it filed", async () => {
  const first = mintPublicId();
  const second = mintPublicId();
  const requestId = crypto.randomUUID();

  await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme",
    requestId: crypto.randomUUID(),
  });
  await directory().setProjectOwner(NOW, {
    code: "ACME",
    session: first,
    requestId,
  });
  await directory().setSettings({ enabled: true });

  const members = () =>
    inObject("projects", (sql) =>
      sql
        .exec<{ public_id: string; project: string; via: string }>(
          "SELECT public_id, project, via FROM member ORDER BY project, via",
        )
        .toArray(),
    );

  // Writing while it owns the project claims one member row, `via owner`.
  await expect(
    directory().issuesAccess({ actor: first, ancestors: [], write: true }),
  ).resolves.toMatchObject({ enabled: true, code: "ACME" });
  expect(await members()).toEqual([{ public_id: first, project: "ACME", via: "owner" }]);

  // What it filed stays filed: the issues are the project's, not the ownership's.
  const filed = await projectObject("ACME").createIssue(NOW, {
    title: "Filed while owning",
    author: first,
    requestId: crypto.randomUUID(),
  });

  // Clearing the owner removes that row in the same write, so its next write resolves to GEN.
  await expect(
    directory().setProjectOwner(NOW + 1, {
      code: "ACME",
      session: null,
      requestId: crypto.randomUUID(),
    }),
  ).resolves.toMatchObject({ project: { ownerSession: null } });
  expect(await members()).toEqual([]);

  await expect(
    directory().issuesAccess({ actor: first, ancestors: [], write: true }),
  ).resolves.toMatchObject({ enabled: true, code: "GEN" });
  await expect(
    projectObject("ACME").getIssue({ number: filed.issue.number }),
  ).resolves.toMatchObject({ issue: { author: first, title: "Filed while owning" } });

  // Moving the owner: the new session is in, the old one does not resolve to the project any more.
  await directory().setProjectOwner(NOW + 2, {
    code: "ACME",
    session: second,
    requestId: crypto.randomUUID(),
  });

  expect(await members()).toEqual([{ public_id: first, project: "GEN", via: "general" }]);

  await expect(
    directory().issuesAccess({ actor: first, ancestors: [], write: true }),
  ).resolves.toMatchObject({ enabled: true, code: "GEN" });
  await expect(
    directory().issuesAccess({ actor: second, ancestors: [], write: true }),
  ).resolves.toMatchObject({ enabled: true, code: "ACME" });

  // A replay of the move writes nothing at all: a member row made after it is not deleted again.
  await expect(
    directory().setProjectOwner(NOW + 3, {
      code: "ACME",
      session: mintPublicId(),
      requestId: crypto.randomUUID(),
    }),
  ).resolves.toMatchObject({ project: { ownerSession: expect.any(String) } });

  const before = await members();

  await expect(
    directory().setProjectOwner(NOW + 4, { code: "ACME", session: null, requestId }),
  ).resolves.toMatchObject({ project: { ownerSession: first } });

  expect(await members()).toEqual(before);
});

it("revokes only what an ownership wrote, and leaves a join and a fallback row alone", async () => {
  const owner = mintPublicId();
  const worker = mintPublicId();
  const alone = mintPublicId();

  await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme",
    requestId: crypto.randomUUID(),
  });
  await directory().setSettings({ enabled: true });
  await directory().setProjectOwner(NOW, {
    code: "ACME",
    session: owner,
    requestId: crypto.randomUUID(),
  });

  const members = () =>
    inObject("projects", (sql) =>
      sql
        .exec<{ public_id: string; project: string; via: string }>(
          "SELECT public_id, project, via FROM member ORDER BY project, via",
        )
        .toArray(),
    );

  // Three ways to land in a project: owning it, resolving through the session that owns it, and
  // having no project at all (GEN, everyone's fallback).
  await directory().issuesAccess({ actor: owner, ancestors: [], write: true });
  await directory().issuesAccess({ actor: worker, ancestors: [owner], write: true });
  await directory().issuesAccess({ actor: alone, ancestors: [], write: true });

  expect(await members()).toEqual([
    { public_id: owner, project: "ACME", via: "owner" },
    { public_id: worker, project: "ACME", via: "parent" },
    { public_id: alone, project: "GEN", via: "general" },
  ]);

  await directory().setProjectOwner(NOW + 1, {
    code: "ACME",
    session: null,
    requestId: crypto.randomUUID(),
  });

  // Only the row the ownership wrote is deleted. The worker keeps resolving through the project it
  // joined (a member row outlives no join by being deleted), and the fallback row was never the
  // ownership's.
  expect(await members()).toEqual([
    { public_id: worker, project: "ACME", via: "parent" },
    { public_id: alone, project: "GEN", via: "general" },
  ]);
});
