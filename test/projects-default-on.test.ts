import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Agent } from "../src/agent";
import { IssuesToolDescription, IssuesToolInput } from "../src/issues-tool";
import { GENERAL_BOOTSTRAP_REQUEST, Projects, projectObjectName } from "../src/projects";
import { mintPublicId } from "../src/session-id";
import { Home, prepare, scripted } from "./parity";
import "./meta";
import { headers, signIn } from "./session";

/**
 * The tracker is ON by default: no stored choice is on, only an explicit `false` is off, and an
 * explicit choice survives an upgrade, a restart and every read. The first on request bootstraps
 * the general project in the tracker's own directory (one project row and one `meta` bootstrap
 * marker, never a clients' request-log row), never in `owner`; a failed bootstrap is a 503, never an
 * "on" without GEN; two first requests still make one GEN.
 */

const NOW = 1_700_000_000_000;

function inObject<T>(name: string, run: (sql: SqlStorage) => T) {
  return runInDurableObject(env.PROJECTS.getByName(name), (_instance, state) =>
    run(state.storage.sql),
  );
}

const count = (sql: SqlStorage, table: string) =>
  sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).toArray()[0]?.count ?? 0;

const directory = () => env.PROJECTS.getByName("projects");

const setting = (path = "") =>
  SELF.fetch(`https://worker/api/settings/projects${path}`, { headers });

const projects = () => SELF.fetch("https://worker/api/projects", { headers });

function put(enabled: boolean) {
  return SELF.fetch("https://worker/api/settings/projects", {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
}

/** A directory as the build before this branch left it: schema 2, and the choice it stored. */
function seedOlder(choice: "true" | "false" | undefined) {
  return inObject("projects", (sql) => {
    sql.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
    sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '2')");

    if (choice !== undefined)
      sql.exec("INSERT INTO meta (key, value) VALUES ('enabled', ?)", choice);

    sql.exec(`CREATE TABLE project (
      code TEXT PRIMARY KEY COLLATE NOCASE,
      title TEXT NOT NULL,
      description TEXT,
      owner_session TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER,
      object_name TEXT,
      code_revision INTEGER NOT NULL DEFAULT 0
    )`);
  });
}

beforeEach(signIn);

afterEach(() => vi.restoreAllMocks());

/**
 * The two scenarios that start from a full reset declare it with `meta.home`: the reset runs in
 * the hook's 10 s budget rather than the test's 5 s one, which a loaded CI machine can spend on
 * storage alone. Every other test in this file continues the same running deployment on purpose
 * (they assert what an upgrade, a switch or a race leaves behind), so it keeps its state.
 */
beforeEach(async (context) => {
  const home = context.task.meta.home;

  if (home !== "owner" && home !== "session-object") return;

  await prepare(home);
});

it("turns a fresh deployment on with its first request and writes GEN in the directory", async () => {
  const response = await setting();

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ enabled: true });

  const rows = await inObject("projects", (sql) => ({
    projects: sql
      .exec<{ code: string; title: string; owner_session: string | null }>(
        "SELECT code, title, owner_session FROM project",
      )
      .toArray(),
    requests: sql
      .exec<{ request_key: string; kind: string }>("SELECT request_key, kind FROM request")
      .toArray(),
    bootstrap: sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'general_bootstrap'")
      .toArray()[0]?.value,
    enabled: sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'enabled'")
      .toArray()[0]?.value,
    version: sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
      .toArray()[0]?.value,
  }));

  expect(rows.projects).toEqual([{ code: "GEN", title: "General", owner_session: null }]);
  expect(rows.requests).toEqual([]);
  expect(rows.bootstrap).toMatch(/^\d+$/);
  // On is the absence of a choice: the first request does not write "true" over the default.
  expect(rows.enabled).toBeUndefined();
  expect(rows.version).toBe("5");

  // The list carries GEN, and the next read writes nothing more.
  const listed = await projects();

  expect(listed.status).toBe(200);
  await expect(listed.json()).resolves.toMatchObject({ projects: [{ code: "GEN" }] });
  expect(await inObject("projects", (sql) => count(sql, "request"))).toBe(0);

  await setting();
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
  expect(await inObject("projects", (sql) => count(sql, "request"))).toBe(0);
});

it("keeps an explicit off through an upgrade, a restart and reads, and never creates GEN", async () => {
  await seedOlder("false");

  const first = await setting();

  expect(first.status).toBe(200);
  await expect(first.json()).resolves.toEqual({ enabled: false });
  expect((await projects()).status).toBe(404);

  await abortAllDurableObjects();

  const again = await setting();

  await expect(again.json()).resolves.toEqual({ enabled: false });

  const rows = await inObject("projects", (sql) => ({
    enabled: sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'enabled'")
      .toArray()[0]?.value,
    version: sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
      .toArray()[0]?.value,
    projects: count(sql, "project"),
  }));

  expect(rows).toEqual({ enabled: "false", version: "5", projects: 0 });
});

it("reads an older deployment with no stored choice as on, then bootstraps GEN", async () => {
  await seedOlder(undefined);

  const response = await setting();

  await expect(response.json()).resolves.toEqual({ enabled: true });
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
  expect(await inObject("projects", (sql) => count(sql, "request"))).toBe(0);
});

it("keeps an explicit on through the upgrade, and bootstraps GEN once", async () => {
  await seedOlder("true");

  await expect(setting().then((response) => response.json())).resolves.toEqual({ enabled: true });

  await abortAllDurableObjects();

  await expect(setting().then((response) => response.json())).resolves.toEqual({ enabled: true });

  const rows = await inObject("projects", (sql) => ({
    enabled: sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'enabled'")
      .toArray()[0]?.value,
    projects: count(sql, "project"),
    requests: count(sql, "request"),
  }));

  expect(rows).toEqual({ enabled: "true", projects: 1, requests: 0 });
});

it("stores an explicit true when the switch had no row", async () => {
  const turnedOn = await put(true);

  await expect(turnedOn.json()).resolves.toEqual({ enabled: true });
  expect(
    await inObject(
      "projects",
      (sql) =>
        sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'enabled'").toArray()[0]
          ?.value,
    ),
  ).toBe("true");
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
});

it("stores an explicit false when the switch had no row, and writes no project", async () => {
  const turnedOff = await put(false);

  await expect(turnedOff.json()).resolves.toEqual({ enabled: false });
  expect(
    await inObject(
      "projects",
      (sql) =>
        sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'enabled'").toArray()[0]
          ?.value,
    ),
  ).toBe("false");
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(0);
});

it("leaves GEN harmless when the tracker is turned off", async () => {
  expect((await put(true)).status).toBe(200);
  expect((await put(false)).status).toBe(200);

  await expect(setting().then((response) => response.json())).resolves.toEqual({ enabled: false });
  expect((await projects()).status).toBe(404);
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
});

it("answers on an older directory that already has GEN, without asking for a bootstrap it lacks", async () => {
  await seedOlder("true");

  await inObject("projects", (sql) =>
    sql.exec(
      "INSERT INTO project (code, title, description, owner_session, created_at, archived_at) VALUES ('GEN', 'General', NULL, NULL, ?, NULL)",
      NOW,
    ),
  );

  const bootstrap = vi.spyOn(Projects.prototype, "ensureGeneralProject");

  bootstrap.mockImplementation(() => {
    throw new Error('The RPC receiver does not implement "ensureGeneralProject".');
  });

  const response = await setting();

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ enabled: true });
  expect(bootstrap).not.toHaveBeenCalled();
});

it("recreates GEN without deleting a client request row that used the fixed key", async () => {
  await seedOlder("true");

  await inObject("projects", (sql) => {
    sql.exec(`CREATE TABLE request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
    sql.exec(
      "INSERT INTO request (request_key, kind, result, at) VALUES (?, 'ensure-general', '{}', ?)",
      GENERAL_BOOTSTRAP_REQUEST,
      NOW,
    );
  });

  const response = await setting();

  await expect(response.json()).resolves.toEqual({ enabled: true });
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
  expect(await inObject("projects", (sql) => count(sql, "request"))).toBe(1);
});

it("refuses to archive GEN by its code and its alias, while renaming it stays allowed", async () => {
  expect((await setting()).status).toBe(200);

  const archive = (code: string) =>
    SELF.fetch(`https://worker/api/projects/${code}/archive`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID() }),
    });

  const byCode = await archive("GEN");

  expect(byCode.status).toBe(409);
  await expect(byCode.json()).resolves.toEqual({
    error: "The general project cannot be archived.",
  });

  const renamed = await SELF.fetch("https://worker/api/projects/GEN/rename", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ newCode: "GENA", requestId: crypto.randomUUID() }),
  });

  expect(renamed.status).toBe(200);

  for (const code of ["GEN", "GENA"]) {
    const response = await archive(code);

    expect(response.status, code).toBe(409);
    await expect(response.json(), code).resolves.toEqual({
      error: "The general project cannot be archived.",
    });
  }

  await expect(setting().then((response) => response.json())).resolves.toEqual({ enabled: true });
});

it("refuses on with an archived GEN and never unarchives it silently", async () => {
  expect((await setting()).status).toBe(200);

  // An older build could have archived it before the refusal above existed: seed that shape.
  await inObject("projects", (sql) =>
    sql.exec("UPDATE project SET archived_at = ? WHERE code = 'GEN'", NOW + 1),
  );

  await runInDurableObject(directory(), async (instance) => {
    await expect(
      instance.ensureGeneralProject(NOW + 2, {
        requestId: GENERAL_BOOTSTRAP_REQUEST,
        bootstrap: true,
      }),
    ).rejects.toThrow("archived");
  });

  const archived = await setting();

  expect(archived.status).toBe(503);
  await expect(archived.json()).resolves.toMatchObject({
    error: expect.stringContaining("archived"),
  });
  expect(
    await inObject(
      "projects",
      (sql) =>
        sql
          .exec<{ archived_at: number | null }>(
            "SELECT archived_at FROM project WHERE code = 'GEN'",
          )
          .toArray()[0]?.archived_at,
    ),
  ).not.toBeNull();

  await directory().unarchiveProject(NOW + 2, { code: "GEN", requestId: crypto.randomUUID() });

  await expect(setting().then((response) => response.json())).resolves.toEqual({ enabled: true });
});

it("blocks only operations that need GEN when GEN is archived", async () => {
  expect((await setting()).status).toBe(200);

  const owner = mintPublicId();

  await directory().createProject(NOW, {
    code: "ACME",
    title: "Acme",
    ownerSession: owner,
    requestId: crypto.randomUUID(),
  });

  await env.PROJECTS.getByName(projectObjectName("ACME")).createIssue(NOW, {
    title: "Kept",
    author: "owner",
    requestId: crypto.randomUUID(),
  });

  await inObject("projects", (sql) =>
    sql.exec("UPDATE project SET archived_at = ? WHERE code = 'GEN'", NOW + 1),
  );

  expect((await setting()).status).toBe(503);
  expect((await projects()).status).toBe(503);
  expect(
    (
      await SELF.fetch("https://worker/api/projects/events", {
        headers: { ...headers, Upgrade: "websocket" },
      })
    ).status,
  ).toBe(503);

  // A per-project route and a session resolving to its own project do not need GEN.
  expect((await SELF.fetch("https://worker/api/projects/ACME/issues", { headers })).status).toBe(
    200,
  );
  await expect(
    directory().issuesAccess({ actor: owner, ancestors: [], write: false }),
  ).resolves.toMatchObject({ enabled: true, code: "ACME" });

  await runInDurableObject(directory(), async (instance) => {
    await expect(
      instance.issuesAccess({ actor: "unbound-session", ancestors: [], write: false }),
    ).rejects.toThrow("archived");
  });
});

it("checks the switch itself, while the internal bootstrap may run just before turn-on", async () => {
  await directory().setSettings({ enabled: false });

  await runInDurableObject(directory(), async (instance) => {
    await expect(
      instance.ensureGeneralProject(NOW, { requestId: crypto.randomUUID() }),
    ).rejects.toThrow("The issue tracker is off.");
  });
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(0);

  await directory().ensureGeneralProject(NOW, {
    requestId: GENERAL_BOOTSTRAP_REQUEST,
    bootstrap: true,
  });
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
});

it("makes one GEN when two first requests race", async () => {
  const [one, two] = await Promise.all([setting(), projects()]);

  expect(one.status).toBe(200);
  expect(two.status).toBe(200);

  const rows = await inObject("projects", (sql) => ({
    projects: count(sql, "project"),
    requests: count(sql, "request"),
    general: sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM project WHERE code = 'GEN'")
      .toArray()[0]?.count,
  }));

  expect(rows).toEqual({ projects: 1, requests: 0, general: 1 });
});

it("answers 503 and retries when the bootstrap write fails", async () => {
  const bootstrap = vi.spyOn(Projects.prototype, "ensureGeneralProject");

  bootstrap.mockImplementationOnce(() => {
    throw new Error("storage gone");
  });

  const failed = await setting();

  expect(failed.status).toBe(503);
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(0);

  const retried = await setting();

  expect(retried.status).toBe(200);
  await expect(retried.json()).resolves.toEqual({ enabled: true });
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
});

it(
  "counts the one-time session migration and the first tracker request",
  { meta: { home: "session-object" } },
  async () => {
    const home = new Home("session-object");

    try {
      home.script(scripted([{ say: "Ready" }]));
      await home.startWeb("Ready?", { answer: "Ready" });

      const sessionOps = await runInDurableObject(home.stub, async (agent, state) => {
        await state.storage.delete("migration:session-issues-tool");

        const get = vi.spyOn(state.storage, "get");
        const put = vi.spyOn(state.storage, "put");
        const list = vi.spyOn(state.storage, "list");
        const exec = vi.spyOn(state.storage.sql, "exec");
        const snapshot = vi.spyOn(agent["harness"], "snapshot");
        const commit = vi.spyOn(agent["harness"], "commit");

        await agent["upgradeIssuesTool"]();

        return {
          get: get.mock.calls.length,
          put: put.mock.calls.length,
          list: list.mock.calls.length,
          sql: exec.mock.calls.length,
          snapshot: snapshot.mock.calls.length,
          commit: commit.mock.calls.length,
        };
      });

      expect(sessionOps).toEqual({ get: 1, put: 1, list: 0, sql: 0, snapshot: 0, commit: 1 });

      const ownerOps = await runInDurableObject(
        env.AGENT.getByName("owner"),
        async (agent, state) => {
          const get = vi.spyOn(state.storage, "get");
          const put = vi.spyOn(state.storage, "put");
          const list = vi.spyOn(state.storage, "list");
          const exec = vi.spyOn(state.storage.sql, "exec");
          const snapshot = vi.spyOn(agent["harness"], "snapshot");
          const commit = vi.spyOn(agent["harness"], "commit");

          return {
            get: () => get.mock.calls.length,
            put: () => put.mock.calls.length,
            list: () => list.mock.calls.length,
            sql: () => exec.mock.calls.length,
            snapshot: () => snapshot.mock.calls.length,
            commit: () => commit.mock.calls.length,
          };
        },
      );

      await setting();

      expect({
        get: ownerOps.get(),
        put: ownerOps.put(),
        list: ownerOps.list(),
        sql: ownerOps.sql(),
        snapshot: ownerOps.snapshot(),
        commit: ownerOps.commit(),
      }).toEqual({ get: 0, put: 0, list: 0, sql: 0, snapshot: 0, commit: 0 });
    } finally {
      await abortAllDurableObjects();
      vi.restoreAllMocks();
    }
  },
);

it(
  "does no tracker work on a normal turn without the issues tool",
  { meta: { home: "owner" } },
  async () => {
    const home = new Home("owner");

    try {
      home.script(scripted([{ say: "Ready" }]));

      await home.startWeb("Ready?", { answer: "Ready" });

      const settings = vi.spyOn(Projects.prototype, "settings");
      const list = vi.spyOn(Projects.prototype, "listProjects");
      const access = vi.spyOn(Projects.prototype, "issuesAccess");
      const origin = vi.spyOn(Agent.prototype, "issuesOrigin");

      home.script(scripted([{ say: "Just text" }]));

      await home.prompt("Say something", { answer: "Just text" });

      expect([settings, list, access, origin].every((spy) => spy.mock.calls.length === 0)).toBe(
        true,
      );
    } finally {
      await abortAllDurableObjects();
      vi.restoreAllMocks();
    }
  },
);

it("keeps the issues tool description short, generic and free of repository names", () => {
  const description = IssuesToolDescription;
  const fields = Object.keys(IssuesToolInput.fields);

  expect(description.length).toBeLessThanOrEqual(300);
  expect(description.trim().split(/\s+/).length).toBeLessThanOrEqual(50);
  expect(description).not.toMatch(/rozenmd|github\.com|dolly/i);
  expect(description).toContain("ACME-12");
  expect(fields).toEqual([
    "action",
    "project",
    "number",
    "title",
    "description",
    "status",
    "comment",
    "epic",
    "repository",
    "pull_number",
    "requestId",
    "after",
    "limit",
  ]);
});

it("does no tracker work on a session list or a turn that does not call the tool", async () => {
  const trackerCalls = vi.spyOn(Projects.prototype, "settings");
  const list = vi.spyOn(Projects.prototype, "listProjects");
  const access = vi.spyOn(Projects.prototype, "issuesAccess");
  const origin = vi.spyOn(Agent.prototype, "issuesOrigin");

  // The session list is not the tracker: it must not ask the directory anything.
  await SELF.fetch("https://worker/api/sessions", { headers });

  expect([trackerCalls, list, access, origin].every((spy) => spy.mock.calls.length === 0)).toBe(
    true,
  );
});
