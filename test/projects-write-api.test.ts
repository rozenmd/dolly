import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  commentRequestIdFor,
  createNeedsYouCommentError,
  projectObjectName,
  Projects,
} from "../src/projects";
import { mintObjectSessionId, mintPublicId } from "../src/session-id";
import { projectView, ProjectAnswer, RenameAnswer } from "../src/projects-routes";
import { createCommentVector } from "./create-comment-fixture";
import { olderProjectCreates } from "./older-project";
import { headers, signIn } from "./session";

/**
 * The issue tracker's write API and its switch routes (src/projects-routes.ts), driven through the
 * Worker entry the way the web app calls it: real Durable Objects and real SQLite storage, the
 * directory named `projects`, one object per project, and the switch in that directory's own `meta`
 * table.
 *
 * Off, every write answers what an unknown path answers, after exactly one read-only call on the
 * directory and none on a project object; the two `/api/settings/projects` routes are the exception,
 * because they are how the tracker is turned on. On, each write is one transaction in the object it
 * names, keyed by the caller's `requestId`, and its answer is the record in the read routes' own
 * shape. Calls are counted on the class prototype, the way test/auth.test.ts counts `Auth` calls:
 * these tests share the Worker's isolate, so a spy sees the call an object makes.
 */

const NOW = 1_700_000_000_000;

/** What a route answers when an object cannot answer it. */
const UNAVAILABLE = "The issue tracker is unavailable right now";

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName("projects");

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

/** One synchronous read or write inside an object, through its own SQLite handle. */
function inObject<T>(name: string, run: (sql: SqlStorage) => T) {
  return runInDurableObject(env.PROJECTS.getByName(name), (_instance, state) =>
    run(state.storage.sql),
  );
}

function count(sql: SqlStorage, table: string) {
  return sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).toArray()[0]?.count;
}

/** The tables an object's database holds: a `Projects` method creates them on its first call. */
function tables(name: string) {
  return inObject(name, (sql) =>
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name),
  );
}

/** Turn the tracker on the way the object's setter does, for tests that are not about the route. */
async function trackerOn() {
  await directory().setSettings({ enabled: true });
}

async function newProject(code: string, title = `${code} work`) {
  return (await directory().createProject(NOW, { code, title, requestId: uuid() })).project;
}

async function newIssue(code: string, title: string) {
  return (await projectObject(code).createIssue(NOW, { title, author: "owner", requestId: uuid() }))
    .issue;
}

/** A JSON body as a test spells it: the fields a route reads, and ones it must ignore. */
type SentBody = { readonly [field: string]: string | number | boolean | null | undefined };

/** One tracker request, signed in as the owner, with a JSON body when it carries one. */
function request(
  method: string,
  path: string,
  body?: SentBody,
  extra: Record<string, string> = {},
) {
  if (body === undefined)
    return SELF.fetch(`https://worker${path}`, { method, headers: { ...headers, ...extra } });

  return SELF.fetch(`https://worker${path}`, {
    method,
    headers: { ...headers, ...extra, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** What a route answers, as the fields these tests read. */
type Body = {
  error?: string;
  enabled?: boolean;
  projects?: {
    code: string;
    title: string;
    description: string | null;
    ownerSession?: string | null;
    isGeneral?: boolean;
    archived: boolean;
  }[];
  project?: {
    code: string;
    title: string;
    description: string | null;
    ownerSession?: string | null;
    archived: boolean;
    createdAt: number;
    counts?: { needsYou: number; inReview: number; done: number };
  };
  code?: string;
  issues?: { number: number; code: string; key: string; status: string }[];
  issue?: {
    number: number;
    code: string;
    key: string;
    epicNumber: number | null;
    title: string;
    description: string | null;
    status: string;
    statusBy: string | null;
    author: string;
    doneAt: number | null;
  };
  epic?: { number: number; code: string; key: string; title: string };
  comment?: {
    id: number;
    itemKind: string;
    itemNumber: number;
    body: string;
    author: string;
    createdAt: number;
  } | null;
  comments?: { id: number; body: string; author: string }[];
};

async function call(
  method: string,
  path: string,
  body?: SentBody,
  extra: Record<string, string> = {},
): Promise<{ status: number; body: Body }> {
  const response = await request(method, path, body, extra);

  // SAFETY: every field `Body` names is one the route's own answer schema carries (the schemas in
  // src/projects-routes.ts); a response that is not that shape fails the assertions below rather
  // than passing silently.
  return { status: response.status, body: (await response.json()) as Body };
}

/** Every `Projects` method these routes can reach, so a test can say which ones a request moved. */
const TRACKER_METHODS = [
  "settings",
  "setSettings",
  "ensureGeneralProject",
  "listProjects",
  "resolve",
  "createProject",
  "updateProject",
  "archiveProject",
  "unarchiveProject",
  "setProjectOwner",
  "renameProjectCode",
  "setCode",
  "createIssue",
  "updateIssue",
  "addComment",
  "ownerUpdateIssue",
  "ownerReply",
  "ownerReplyRetry",
  "listIssues",
  "getIssue",
] as const;

type TrackerMethod = (typeof TRACKER_METHODS)[number];

/** No call at all: what a request that never reaches the tracker leaves behind. */
const NONE: Record<TrackerMethod, number> = {
  settings: 0,
  setSettings: 0,
  ensureGeneralProject: 0,
  listProjects: 0,
  resolve: 0,
  createProject: 0,
  updateProject: 0,
  archiveProject: 0,
  unarchiveProject: 0,
  setProjectOwner: 0,
  renameProjectCode: 0,
  setCode: 0,
  createIssue: 0,
  updateIssue: 0,
  addComment: 0,
  ownerUpdateIssue: 0,
  ownerReply: 0,
  ownerReplyRetry: 0,
  listIssues: 0,
  getIssue: 0,
};

/** The calls every `Projects` method got, counted on the class prototype. */
function trackerCalls() {
  const spies = {
    settings: vi.spyOn(Projects.prototype, "settings"),
    setSettings: vi.spyOn(Projects.prototype, "setSettings"),
    ensureGeneralProject: vi.spyOn(Projects.prototype, "ensureGeneralProject"),
    listProjects: vi.spyOn(Projects.prototype, "listProjects"),
    resolve: vi.spyOn(Projects.prototype, "resolve"),
    createProject: vi.spyOn(Projects.prototype, "createProject"),
    updateProject: vi.spyOn(Projects.prototype, "updateProject"),
    archiveProject: vi.spyOn(Projects.prototype, "archiveProject"),
    unarchiveProject: vi.spyOn(Projects.prototype, "unarchiveProject"),
    setProjectOwner: vi.spyOn(Projects.prototype, "setProjectOwner"),
    renameProjectCode: vi.spyOn(Projects.prototype, "renameProjectCode"),
    setCode: vi.spyOn(Projects.prototype, "setCode"),
    createIssue: vi.spyOn(Projects.prototype, "createIssue"),
    updateIssue: vi.spyOn(Projects.prototype, "updateIssue"),
    addComment: vi.spyOn(Projects.prototype, "addComment"),
    ownerUpdateIssue: vi.spyOn(Projects.prototype, "ownerUpdateIssue"),
    ownerReply: vi.spyOn(Projects.prototype, "ownerReply"),
    ownerReplyRetry: vi.spyOn(Projects.prototype, "ownerReplyRetry"),
    listIssues: vi.spyOn(Projects.prototype, "listIssues"),
    getIssue: vi.spyOn(Projects.prototype, "getIssue"),
  };

  return {
    clear: () => {
      for (const spy of Object.values(spies)) spy.mockClear();
    },
    calls: () => {
      const counted: Record<TrackerMethod, number> = { ...NONE };

      for (const method of TRACKER_METHODS) counted[method] = spies[method].mock.calls.length;

      return counted;
    },
  };
}

beforeEach(signIn);

beforeEach(async () => {
  // These writes start from the old off state; default-on is covered separately.
  await directory().setSettings({ enabled: false });
});

// The spies below patch a class prototype in the isolate the whole worker shares: leave nothing
// installed for the next test.
afterEach(() => vi.restoreAllMocks());

it("requires the owner's sign-in on every new route", async () => {
  const routes: [string, string][] = [
    ["GET", "/api/settings/projects"],
    ["PUT", "/api/settings/projects"],
    ["POST", "/api/projects"],
    ["PATCH", "/api/projects/ACME"],
    ["GET", "/api/projects/events"],
    ["GET", "/api/projects/ACME/epics"],
    ["GET", "/api/projects/ACME/epics/1"],
    ["POST", "/api/projects/ACME/epics"],
    ["PATCH", "/api/projects/ACME/epics/1"],
    ["POST", "/api/projects/ACME/epics/1/comments"],
    ["POST", "/api/projects/ACME/issues/1/pulls"],
    ["POST", "/api/projects/ACME/issues/1/pulls/unlink"],
    ["POST", "/api/projects/ACME/archive"],
    ["POST", "/api/projects/ACME/unarchive"],
    ["PUT", "/api/projects/ACME/owner"],
    ["POST", "/api/projects/ACME/rename"],
    ["POST", "/api/projects/ACME/issues"],
    ["PATCH", "/api/projects/ACME/issues/1"],
    ["POST", "/api/projects/ACME/issues/1/comments"],
    ["POST", "/api/projects/ACME/issues/1/comments/1/rearm"],
  ];

  for (const [method, path] of routes) {
    const response = await SELF.fetch(`https://worker${path}`, { method });

    expect(response.status, path).toBe(401);
    expect(await response.json(), path).toEqual({ error: "Sign in with GitHub" });
  }
});

it("refuses a cross-origin write before any tracker object is asked", async () => {
  const { calls } = trackerCalls();

  const crossOrigin = { Origin: "https://evil.example" };

  for (const response of [
    await request("PUT", "/api/settings/projects", { enabled: true }, crossOrigin),
    await request(
      "POST",
      "/api/projects",
      { code: "ACME", title: "Acme work", requestId: uuid() },
      crossOrigin,
    ),
    await request(
      "PATCH",
      "/api/projects/ACME",
      { title: "Acme work", requestId: uuid() },
      crossOrigin,
    ),
    await request("POST", "/api/projects/ACME/archive", { requestId: uuid() }, crossOrigin),
    await request("POST", "/api/projects/ACME/unarchive", { requestId: uuid() }, crossOrigin),
    await request(
      "PUT",
      "/api/projects/ACME/owner",
      { session: null, requestId: uuid() },
      crossOrigin,
    ),
    await request(
      "POST",
      "/api/projects/ACME/rename",
      { newCode: "ZENO", requestId: uuid() },
      crossOrigin,
    ),
    await request(
      "POST",
      "/api/projects/ACME/issues",
      { title: "An issue", requestId: uuid() },
      crossOrigin,
    ),
    await request(
      "PATCH",
      "/api/projects/ACME/issues/1",
      { title: "An issue", requestId: uuid() },
      crossOrigin,
    ),
    await request(
      "POST",
      "/api/projects/ACME/issues/1/comments",
      { text: "A comment", requestId: uuid() },
      crossOrigin,
    ),
    await request(
      "POST",
      "/api/projects/ACME/issues/1/comments/1/rearm",
      { requestId: uuid() },
      crossOrigin,
    ),
  ]) {
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Cross-origin request refused" });
  }

  expect(calls()).toEqual(NONE);
});

it("keeps every tracker write answering the unmatched path while the switch is off", async () => {
  // What a path the Worker does not know answers: the off answer has to be that, byte for byte, so
  // nothing about the tracker can be probed while it is off (a bad body included).
  const unmatched = await SELF.fetch("https://worker/api/no-such-route", { headers });
  const unmatchedBody = await unmatched.text();
  const { calls, clear } = trackerCalls();

  const writes: [string, string, SentBody][] = [
    ["POST", "/api/projects", { code: "ACME", title: "Acme work", requestId: uuid() }],
    ["PATCH", "/api/projects/ACME", { title: "Acme work", requestId: uuid() }],
    ["POST", "/api/projects/ACME/archive", { requestId: uuid() }],
    ["POST", "/api/projects/ACME/unarchive", { requestId: uuid() }],
    ["PUT", "/api/projects/ACME/owner", { session: null, requestId: uuid() }],
    ["POST", "/api/projects/ACME/rename", { newCode: "ZENO", requestId: uuid() }],
    ["POST", "/api/projects/ACME/issues", { title: "An issue", requestId: uuid() }],
    ["PATCH", "/api/projects/ACME/issues/1", { title: "An issue", requestId: uuid() }],
    ["POST", "/api/projects/ACME/issues/1/comments", { text: "A comment", requestId: uuid() }],
    // A bad body is not an error while off either: what does not exist parses nothing.
    ["POST", "/api/projects", {}],
    ["PATCH", "/api/projects/ab", {}],
  ];

  for (const [method, path, body] of writes) {
    clear();

    const response = await request(method, path, body);

    expect(response.status, path).toBe(unmatched.status);
    expect(response.statusText, path).toBe(unmatched.statusText);
    expect(response.headers.get("content-type"), path).toBe(unmatched.headers.get("content-type"));
    expect(response.headers.get("cache-control"), path).toBe(
      unmatched.headers.get("cache-control"),
    );
    expect(await response.text(), path).toBe(unmatchedBody);

    // Exactly one read-only call on the directory (the switch), and nothing else at all.
    expect(calls(), path).toEqual({ ...NONE, settings: 1 });
  }

  // A body that is not JSON at all is not parsed either: the gate answers before the body is read.
  clear();

  const unparseable = await SELF.fetch("https://worker/api/projects", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: "not json",
  });

  expect(unparseable.status).toBe(unmatched.status);
  expect(await unparseable.text()).toBe(unmatchedBody);
  expect(calls()).toEqual({ ...NONE, settings: 1 });

  // No project object was reached: its database holds no tables at all.
  expect(await tables(projectObjectName("ACME"))).toEqual([]);

  // Nothing above changed the switch, and a read of it wrote nothing: the settings PUT is the only
  // way to change it.
  expect((await call("GET", "/api/settings/projects")).body).toEqual({ enabled: false });
  expect(await inObject("projects", (sql) => count(sql, "meta"))).toBe(2);
});

it("answers and changes the switch while the tracker is off, filing GEN once", async () => {
  const { calls, clear } = trackerCalls();

  expect(await call("GET", "/api/settings/projects")).toEqual({
    status: 200,
    body: { enabled: false },
  });
  expect(await inObject("projects", (sql) => count(sql, "meta"))).toBe(2);

  // Off: the tracker's own routes do not exist.
  expect(
    (
      await request("POST", "/api/projects", {
        code: "ACME",
        title: "Acme work",
        requestId: uuid(),
      })
    ).status,
  ).toBe(404);

  clear();

  const on = await call("PUT", "/api/settings/projects", { enabled: true });

  expect(on).toEqual({ status: 200, body: { enabled: true } });
  expect(calls()).toEqual({ ...NONE, settings: 1, ensureGeneralProject: 1, setSettings: 1 });

  // Turning it on filed the general project, once, so the first screen is never empty.
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
  expect(
    (await call("GET", "/api/projects")).body.projects?.map((project) => project.code),
  ).toEqual(["GEN"]);

  // A second PUT that turns on what is already on changes nothing and mints nothing.
  clear();

  expect(await call("PUT", "/api/settings/projects", { enabled: true })).toEqual(on);
  expect(calls()).toEqual({ ...NONE, settings: 1, ensureGeneralProject: 1, setSettings: 1 });
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);

  // Off again. `GEN` is a project, not part of the switch: turning the tracker off keeps it.
  expect(await call("PUT", "/api/settings/projects", { enabled: false })).toEqual({
    status: 200,
    body: { enabled: false },
  });
  expect(await call("GET", "/api/settings/projects")).toEqual({
    status: 200,
    body: { enabled: false },
  });
  expect((await request("GET", "/api/projects")).status).toBe(404);
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);

  // The body is strict: a misspelt field is refused, never read as "off".
  for (const body of [{}, { enabled: "true" }, { enable: true }, { enabled: true, extra: true }]) {
    expect(await call("PUT", "/api/settings/projects", body)).toEqual({
      status: 400,
      body: { error: "Expected { enabled: boolean }" },
    });
  }

  // An ensure answer this build cannot read is not proof the general project exists, so the switch
  // is never written: the tracker must not read on with no general project behind it.
  const ensure = vi.spyOn(Projects.prototype, "ensureGeneralProject");
  const setSettings = vi.spyOn(Projects.prototype, "setSettings");

  // SAFETY: the answer an object this build cannot read would return; it is not a project record,
  // so the route must refuse it rather than trust the call succeeded.
  const unreadableGeneral = { project: { code: "GEN" } } as never;

  ensure.mockResolvedValueOnce(unreadableGeneral);

  // `vi.spyOn` hands back the spy `trackerCalls` already installed, so start its count here.
  clear();

  expect(await call("PUT", "/api/settings/projects", { enabled: true })).toEqual({
    status: 503,
    body: { error: UNAVAILABLE },
  });
  expect(ensure).toHaveBeenCalledTimes(1);
  expect(setSettings).not.toHaveBeenCalled();
  expect(await call("GET", "/api/settings/projects")).toEqual({
    status: 200,
    body: { enabled: false },
  });
});

it("creates, renames, updates, archives and unarchives a project", async () => {
  await trackerOn();

  const created = await call("POST", "/api/projects", {
    code: "acme",
    title: "Acme work",
    description: "The launch",
    requestId: uuid(),
  });

  expect(created).toEqual({
    status: 201,
    body: {
      project: {
        code: "ACME",
        title: "Acme work",
        description: "The launch",
        ownerSession: null,
        isGeneral: false,
        archived: false,
        createdAt: expect.any(Number),
        counts: { needsYou: 0, inReview: 0, done: 0 },
      },
    },
  });

  expect(
    (await call("GET", "/api/projects")).body.projects?.map((project) => project.code),
  ).toEqual(["ACME", "GEN"]);

  // A rename answers the new code, and the route makes the second call that tells the project
  // object, so its own answers name it too.
  const renamed = await call("POST", "/api/projects/ACME/rename", {
    newCode: "ZENO",
    requestId: uuid(),
  });

  expect(renamed.status).toBe(200);
  expect(renamed.body.project).toMatchObject({ code: "ZENO", title: "Acme work" });
  await expect(projectObject("ACME").describe()).resolves.toMatchObject({
    code: "ZENO",
    codeRevision: 1,
  });

  // A write through the retired code answers under the current one.
  const patched = await call("PATCH", "/api/projects/ACME", {
    title: "Zeno work",
    description: null,
    requestId: uuid(),
  });

  expect(patched).toEqual({
    status: 200,
    body: {
      project: {
        code: "ZENO",
        title: "Zeno work",
        description: null,
        ownerSession: null,
        isGeneral: false,
        archived: false,
        createdAt: expect.any(Number),
        counts: { needsYou: 0, inReview: 0, done: 0 },
      },
    },
  });

  // A write through the retired code answers under the current one.
  const throughRetired = await call("POST", "/api/projects/ACME/issues", {
    title: "Through the retired code",
    requestId: uuid(),
  });

  expect(throughRetired.status).toBe(201);
  expect(throughRetired.body).toMatchObject({
    code: "ZENO",
    issue: { code: "ZENO", key: "ZENO-1" },
  });

  const archived = await call("POST", "/api/projects/ACME/archive", { requestId: uuid() });

  expect(archived.status).toBe(200);
  expect(archived.body.project).toMatchObject({ code: "ZENO", archived: true });
  expect(
    (await call("GET", "/api/projects")).body.projects?.map((project) => project.code),
  ).toEqual(["GEN"]);
  expect(
    (await call("GET", "/api/projects?archived=1")).body.projects?.map((project) => project.code),
  ).toEqual(["GEN", "ZENO"]);

  // Archiving hides a project from the tray; it does not close its tracker, so its issues and its
  // title are still writable.
  const issue = await call("POST", "/api/projects/ZENO/issues", {
    title: "Still here",
    requestId: uuid(),
  });

  expect(issue.status).toBe(201);
  expect(issue.body.issue).toMatchObject({ key: "ZENO-2", author: "owner" });
  expect(
    (await call("PATCH", "/api/projects/ZENO", { title: "Zeno, archived", requestId: uuid() })).body
      .project,
  ).toMatchObject({ title: "Zeno, archived", archived: true });

  // Archiving twice is the object's idempotent answer, and unarchiving puts it back.
  const again = await call("POST", "/api/projects/ZENO/archive", { requestId: uuid() });

  expect(again.body.project).toMatchObject({ archived: true });
  expect(
    (await call("POST", "/api/projects/ZENO/unarchive", { requestId: uuid() })).body.project,
  ).toMatchObject({ archived: false });
  expect(
    (await call("GET", "/api/projects")).body.projects?.map((project) => project.code),
  ).toEqual(["GEN", "ZENO"]);
});

it("opens an issue, moves it and comments on it with the owner as author", async () => {
  await trackerOn();
  await newProject("ACME");

  // An epic is a later step's row: it is seeded here the way that step will write it.
  await projectObject("ACME").describe();
  await inObject(projectObjectName("ACME"), (sql) =>
    sql.exec(
      `INSERT INTO epic (number, title, author, created_at, updated_at)
       VALUES (99, 'An epic', 'owner', ?, ?)`,
      NOW,
      NOW,
    ),
  );

  const created = await call("POST", "/api/projects/ACME/issues", {
    title: "The export drops the last row",
    description: "Reproduced twice.",
    status: "done",
    epic: 99,
    // The author is the server's, never a field of the body.
    author: "someone-else",
    requestId: uuid(),
  });

  expect(created.status).toBe(201);
  expect(created.body.code).toBe("ACME");
  expect(created.body.issue).toMatchObject({
    number: 1,
    code: "ACME",
    key: "ACME-1",
    epicNumber: 99,
    title: "The export drops the last row",
    description: "Reproduced twice.",
    status: "done",
    statusBy: null,
    author: "owner",
    doneAt: expect.any(Number),
  });

  // A second issue lands under the code the directory uses now, and the server still authors it.
  const second = await call("POST", "/api/projects/ACME/issues", {
    title: "A second issue",
    requestId: uuid(),
  });

  expect(second.body.issue).toMatchObject({ key: "ACME-2", status: "in review", author: "owner" });

  const moved = await call("PATCH", "/api/projects/ACME/issues/1", {
    status: "needs you",
    comment: "Which column order do you want?",
    requestId: uuid(),
  });

  expect(moved.status).toBe(200);
  expect(moved.body.code).toBe("ACME");
  expect(moved.body.issue).toMatchObject({ key: "ACME-1", status: "needs you", statusBy: "owner" });
  expect(moved.body.comment).toMatchObject({
    itemKind: "issue",
    itemNumber: 1,
    body: "Which column order do you want?",
    author: "owner",
  });

  const commented = await call("POST", "/api/projects/ACME/issues/1/comments", {
    text: "Still looking.",
    requestId: uuid(),
  });

  expect(commented.status).toBe(201);
  expect(commented.body).toMatchObject({
    code: "ACME",
    comment: { itemKind: "issue", itemNumber: 1, body: "Still looking.", author: "owner" },
  });

  // The read routes answer the same records, with the comment the move wrote in the thread.
  const thread = await call("GET", "/api/projects/ACME/issues/1");

  expect(thread.body.code).toBe("ACME");
  expect(thread.body.issue).toMatchObject({ key: "ACME-1", status: "needs you" });
  expect(thread.body.comments?.map((comment) => comment.body)).toEqual([
    "Which column order do you want?",
    "Still looking.",
  ]);
});

it("keeps the comment an issue or an epic is opened with over HTTP", async () => {
  await trackerOn();

  await newProject("ACME");

  const requestId = uuid();

  const created = await call("POST", "/api/projects/ACME/issues", {
    title: "Opened with a note",
    comment: "The note",
    requestId,
  });

  expect(created.status).toBe(201);
  expect(created.body.issue?.number).toBe(1);
  expect((await call("GET", "/api/projects/ACME/issues/1")).body.comments).toMatchObject([
    { body: "The note", author: "owner" },
  ]);

  expect(
    await call("POST", "/api/projects/ACME/issues", {
      title: "Opened with a note",
      comment: "The note",
      requestId,
    }),
  ).toMatchObject({ status: 201, body: { issue: { number: 1 } } });
  expect((await call("GET", "/api/projects/ACME/issues/1")).body.comments).toHaveLength(1);

  const written = () =>
    inObject(projectObjectName("ACME"), (sql) => ({
      issues: count(sql, "issue"),
      comments: count(sql, "comment"),
      requests: count(sql, "request"),
    }));

  const before = await written();

  const refused = await call("POST", "/api/projects/ACME/issues", {
    title: "Needs the owner",
    status: "needs you",
    requestId: uuid(),
  });

  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain(
    "(failed: comment): creating a `needs you` issue needs a comment in the same call",
  );
  expect(await written()).toEqual(before);

  expect(
    await call("POST", "/api/projects/ACME/issues", {
      title: "Needs the owner",
      status: "needs you",
      comment: "Say what needs doing",
      requestId: uuid(),
    }),
  ).toMatchObject({ status: 201, body: { issue: { number: 2 } } });
  expect((await call("GET", "/api/projects/ACME/issues/2")).body).toMatchObject({
    issue: { status: "needs you" },
    comments: [{ body: "Say what needs doing" }],
  });

  const epicRequest = uuid();

  const epic = await call("POST", "/api/projects/ACME/epics", {
    title: "An epic with a plan",
    comment: "The plan",
    requestId: epicRequest,
  });

  expect(epic.status).toBe(201);
  expect(epic.body.epic?.number).toBeDefined();
  expect(
    (await call("GET", `/api/projects/ACME/epics/${epic.body.epic?.number}`)).body.comments,
  ).toMatchObject([{ body: "The plan", itemKind: "epic", author: "owner", authorTitle: null }]);

  await call("POST", "/api/projects/ACME/epics", {
    title: "An epic with a plan",
    comment: "The plan",
    requestId: epicRequest,
  });

  expect(
    (await call("GET", `/api/projects/ACME/epics/${epic.body.epic?.number}`)).body.comments,
  ).toHaveLength(1);
});

it("finishes a comment an older project object dropped from a create", async () => {
  await trackerOn();
  await newProject("ACME");

  const older = olderProjectCreates();
  const { requestId, commentId } = createCommentVector;

  expect(await commentRequestIdFor(requestId)).toBe(commentId);

  const created = await call("POST", "/api/projects/ACME/issues", {
    title: "Opened by an older object",
    comment: "Kept anyway",
    requestId,
  });

  expect(created.status).toBe(201);
  expect(created.body.comment).toMatchObject({
    body: "Kept anyway",
    itemKind: "issue",
    author: "owner",
    authorTitle: null,
  });
  expect((await call("GET", "/api/projects/ACME/issues/1")).body.comments).toMatchObject([
    { body: "Kept anyway" },
  ]);

  expect(
    await call("POST", "/api/projects/ACME/issues", {
      title: "Opened by an older object",
      comment: "Kept anyway",
      requestId,
    }),
  ).toMatchObject({ status: 201, body: { issue: { number: 1 } } });
  expect((await call("GET", "/api/projects/ACME/issues/1")).body.comments).toHaveLength(1);

  const epic = await call("POST", "/api/projects/ACME/epics", {
    title: "An epic from an older object",
    comment: "The plan",
    requestId: uuid(),
  });

  older.issue.mockRestore();
  older.epic.mockRestore();

  expect(epic.status).toBe(201);
  expect(epic.body.comment).toMatchObject({
    body: "The plan",
    itemKind: "epic",
    author: "owner",
    authorTitle: null,
  });
  expect(
    (await call("GET", `/api/projects/ACME/epics/${epic.body.epic?.number}`)).body.comments,
  ).toMatchObject([{ body: "The plan" }]);
});

it.each(["issue", "epic"] as const)(
  "finishes a failed %s create comment after the project object upgrades",
  async (kind) => {
    await trackerOn();
    await newProject("ACME");

    const stub = env.PROJECTS.getByName(projectObjectName("ACME"));
    const path = `/api/projects/ACME/${kind === "issue" ? "issues" : "epics"}`;
    const { requestId, commentId } = createCommentVector;
    const at = Date.now();
    const title = "Opened on the old build";

    const common = {
      number: 1,
      code: "ACME",
      key: "ACME-1",
      title,
      description: null,
      author: "owner",
      authorTitle: null,
      createdAt: at,
      updatedAt: at,
    };

    const issue = {
      ...common,
      status: "in review" as const,
      statusBy: null,
      doneAt: null,
      epicNumber: null,
      sessionId: null,
    };

    const epic = { ...common, status: "needs you" as const, counts: { issues: 0, done: 0 } };
    const answer = kind === "issue" ? { issue } : { epic };

    await stub.listIssues({});
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;

      if (kind === "issue") {
        sql.exec(
          "INSERT INTO issue (number, title, status, author, created_at, updated_at) VALUES (1, ?, 'in review', 'owner', ?, ?)",
          title,
          at,
          at,
        );
      } else {
        sql.exec(
          "INSERT INTO epic (number, title, author, created_at, updated_at) VALUES (1, ?, 'owner', ?, ?)",
          title,
          at,
          at,
        );
      }

      sql.exec("INSERT INTO seq (name, value) VALUES ('item', 1)");
      sql.exec(
        "INSERT INTO request (request_key, kind, result, at) VALUES (?, ?, ?, ?)",
        requestId,
        `create-${kind}`,
        JSON.stringify(answer),
        at,
      );
    });

    const oldCreate =
      kind === "issue"
        ? vi.spyOn(Projects.prototype, "createIssue").mockResolvedValueOnce({ issue })
        : vi.spyOn(Projects.prototype, "createEpic").mockResolvedValueOnce({ epic });

    const followUp = vi
      .spyOn(Projects.prototype, "addComment")
      .mockRejectedValueOnce(new Error("Object unavailable"));

    const input = { title, requestId, comment: "Finish this note" };

    expect(await call("POST", path, input)).toMatchObject({ status: 503 });
    expect(await call("GET", `${path}/1`)).toMatchObject({ status: 200, body: { comments: [] } });
    oldCreate.mockRestore();

    const replay =
      kind === "issue"
        ? await stub.createIssue(at, { ...input, author: "owner" })
        : await stub.createEpic(at, { ...input, author: "owner" });

    expect(replay).toEqual(answer);
    expect(replay).not.toHaveProperty("comment");

    const recovered = await call("POST", path, input);

    expect(recovered).toMatchObject({
      status: 201,
      body: { [kind]: { number: 1 }, comment: { body: input.comment } },
    });
    expect(await call("POST", path, input)).toEqual(recovered);
    expect(followUp.mock.calls.map(([, value]) => value.requestId)).toEqual([
      commentId,
      commentId,
      commentId,
    ]);
    expect((await call("GET", `${path}/1`)).body.comments).toMatchObject([{ body: input.comment }]);
    expect(await call("GET", `${path}/2`)).toMatchObject({ status: 404 });
  },
);

it.each(["issues", "epics"])(
  "replays a create without a comment on %s without publishing the retry's note",
  async (collection) => {
    await trackerOn();
    await newProject("ACME");

    const path = `/api/projects/ACME/${collection}`;
    const original = { title: "Opened quietly", requestId: uuid() };
    const created = await call("POST", path, original);

    expect(created).toMatchObject({ status: 201, body: { comment: null } });
    expect(await call("POST", path, { ...original, comment: "Do not publish" })).toEqual(created);
    expect(await call("GET", `${path}/1`)).toMatchObject({ status: 200, body: { comments: [] } });
  },
);

it("preflights both create routes before an older project object can write", async () => {
  await trackerOn();
  await newProject("ACME");
  const older = olderProjectCreates();

  for (const collection of ["issues", "epics"]) {
    const path = `/api/projects/ACME/${collection}`;

    for (const comment of ["a".repeat(20_001), " ", "\uD800"]) {
      expect(
        await call("POST", path, { title: "Invalid", comment, requestId: uuid() }),
      ).toMatchObject({ status: 400 });
    }

    expect(
      await call("POST", path, {
        title: "Missing comment",
        status: "needs you",
        requestId: uuid(),
      }),
    ).toEqual({
      status: 400,
      body: { error: createNeedsYouCommentError().message },
    });
  }

  expect(older.issue).not.toHaveBeenCalled();
  expect(older.epic).not.toHaveBeenCalled();
  expect((await projectObject("ACME").listIssues({})).issues).toEqual([]);
  expect((await projectObject("ACME").listEpics({})).epics).toEqual([]);
});

it("syncs a rename even when the client's requestId already wrote an issue", async () => {
  await trackerOn();
  await newProject("ACME");

  // One client id, spent first on an issue in the project object and then on a rename: the
  // directory has its own request log, so the rename commits — and the sync that follows must not
  // be the same id, or the project object would refuse it as another kind and never learn its code.
  const spent = uuid();

  expect(
    (await call("POST", "/api/projects/ACME/issues", { title: "One", requestId: spent })).status,
  ).toBe(201);

  const renamed = await call("POST", "/api/projects/ACME/rename", {
    newCode: "ZENO",
    requestId: spent,
  });

  expect(renamed.status).toBe(200);
  expect(renamed.body.project).toMatchObject({ code: "ZENO" });
  await expect(projectObject("ACME").describe()).resolves.toMatchObject({
    code: "ZENO",
    codeRevision: 1,
  });

  // A retry replays both calls — the directory's rename and the object's sync — and changes nothing.
  expect(
    await call("POST", "/api/projects/ACME/rename", { newCode: "ZENO", requestId: spent }),
  ).toEqual(renamed);
  await expect(projectObject("ACME").describe()).resolves.toMatchObject({
    code: "ZENO",
    codeRevision: 1,
  });
  expect(await inObject("projects", (sql) => count(sql, "request"))).toBe(2);
  expect(await inObject(projectObjectName("ACME"), (sql) => count(sql, "request"))).toBe(2);
});

it("answers a repeated requestId with one project, one issue and one comment", async () => {
  await trackerOn();

  // Concurrently, and then again with the body spelled differently: one project, one answer.
  const projectBody = { code: "ACME", title: "Acme work", requestId: uuid() };

  const [projectFirst, projectSecond] = await Promise.all([
    call("POST", "/api/projects", projectBody),
    call("POST", "/api/projects", projectBody),
  ]);

  expect(projectFirst).toEqual(projectSecond);
  expect(projectFirst.status).toBe(201);
  expect(await call("POST", "/api/projects", { ...projectBody, title: "Ignored" })).toEqual(
    projectFirst,
  );
  expect(await inObject("projects", (sql) => count(sql, "project"))).toBe(1);
  expect(await inObject("projects", (sql) => count(sql, "request"))).toBe(1);

  const issueBody = { title: "One issue", requestId: uuid() };

  const [issueFirst, issueSecond] = await Promise.all([
    call("POST", "/api/projects/ACME/issues", issueBody),
    call("POST", "/api/projects/ACME/issues", issueBody),
  ]);

  expect(issueFirst).toEqual(issueSecond);
  expect(
    await call("POST", "/api/projects/ACME/issues", { ...issueBody, title: "Ignored" }),
  ).toEqual(issueFirst);
  expect(await inObject(projectObjectName("ACME"), (sql) => count(sql, "issue"))).toBe(1);

  const commentBody = { text: "One comment", requestId: uuid() };

  const [commentFirst, commentSecond] = await Promise.all([
    call("POST", "/api/projects/ACME/issues/1/comments", commentBody),
    call("POST", "/api/projects/ACME/issues/1/comments", commentBody),
  ]);

  expect(commentFirst).toEqual(commentSecond);
  expect(
    await call("POST", "/api/projects/ACME/issues/1/comments", {
      ...commentBody,
      text: "Ignored",
    }),
  ).toEqual(commentFirst);
  expect(await inObject(projectObjectName("ACME"), (sql) => count(sql, "comment"))).toBe(1);
});

it("refuses bad input with a 400, a missing project or issue with a 404 and a conflict with a 409", async () => {
  await trackerOn();
  await newProject("ACME");
  await newProject("BETA");

  const first = await newIssue("ACME", "Only issue");

  // 400: the route's own shape rules, decided before an object is asked.
  const refused: [string, string, SentBody | undefined][] = [
    ["POST", "/api/projects", undefined],
    ["POST", "/api/projects", { title: "No code", requestId: uuid() }],
    ["POST", "/api/projects", { code: "ACME", title: "No request id" }],
    ["POST", "/api/projects", { code: "ACME", title: "Not a UUID", requestId: "nope" }],
    ["PATCH", "/api/projects/AB", { title: "Bad code", requestId: uuid() }],
    ["PATCH", "/api/projects/ACME", { title: 42, requestId: uuid() }],
    ["POST", "/api/projects/ACME/archive", {}],
    ["POST", "/api/projects/ACME/rename", { newCode: 42, requestId: uuid() }],
    [
      "POST",
      "/api/projects/ACME/issues",
      { title: "Bad status", status: "blocked", requestId: uuid() },
    ],
    ["POST", "/api/projects/ACME/issues", { title: "Bad epic", epic: 0, requestId: uuid() }],
    ["PATCH", "/api/projects/ACME/issues/0", { title: "Bad number", requestId: uuid() }],
    ["PATCH", "/api/projects/ACME/issues/abc", { title: "Bad number", requestId: uuid() }],
    ["POST", "/api/projects/ACME/issues/1/comments", { text: "No request id" }],
  ];

  for (const [method, path, body] of refused) {
    const answer = await call(method, path, body);

    expect(answer.status, path).toBe(400);
    expect(Object.keys(answer.body), path).toEqual(["error"]);
  }

  // 400: a body that is not JSON at all is a parse this route answers, never a 500.
  const unparseable: { method: string; path: string; body: string }[] = [
    { method: "PUT", path: "/api/settings/projects", body: "not json" },
    { method: "POST", path: "/api/projects", body: "[1, 2]" },
  ];

  for (const one of unparseable) {
    const response = await SELF.fetch(`https://worker${one.path}`, {
      method: one.method,
      headers: { ...headers, "content-type": "application/json" },
      body: one.body,
    });

    expect(response.status, one.path).toBe(400);
  }

  // 400: the rules the object owns, answered in its own words.
  expect(
    (
      await call("POST", "/api/projects", {
        code: "AB",
        title: "Too short",
        requestId: uuid(),
      })
    ).body.error,
  ).toMatch(/failed: code/);
  expect(
    (
      await call("POST", "/api/projects", {
        code: "API",
        title: "Reserved",
        requestId: uuid(),
      })
    ).body.error,
  ).toBe("`API` is a reserved project code");
  expect(
    (
      await call("POST", "/api/projects", {
        code: "GOLF",
        title: "x".repeat(201),
        requestId: uuid(),
      })
    ).body.error,
  ).toMatch(/failed: title/);
  expect(
    (
      await call("POST", "/api/projects/ACME/issues", {
        title: "x".repeat(201),
        requestId: uuid(),
      })
    ).body.error,
  ).toMatch(/failed: title/);
  expect(
    (
      await call("POST", "/api/projects/ACME/issues/1/comments", {
        text: "   ",
        requestId: uuid(),
      })
    ).body.error,
  ).toMatch(/failed: body/);

  // The move to `needs you` needs a comment, and the object is the one that says so.
  const noComment = await call("PATCH", `/api/projects/ACME/issues/${first.number}`, {
    status: "needs you",
    requestId: uuid(),
  });

  expect(noComment.status).toBe(400);
  expect(noComment.body.error).toContain(
    "(failed: comment): moving an issue to `needs you` needs a comment",
  );

  // A refusal writes nothing: the issue is where it was and no comment exists.
  expect((await call("GET", `/api/projects/ACME/issues/${first.number}`)).body.issue).toMatchObject(
    { status: "in review", statusBy: null },
  );
  expect(await inObject(projectObjectName("ACME"), (sql) => count(sql, "comment"))).toBe(0);

  // 404: a well-formed code that names nothing is the route's own words.
  const missing: { method: string; path: string; body: SentBody }[] = [
    { method: "PATCH", path: "/api/projects/GONE", body: { title: "Gone", requestId: uuid() } },
    { method: "POST", path: "/api/projects/GONE/archive", body: { requestId: uuid() } },
    { method: "POST", path: "/api/projects/GONE/unarchive", body: { requestId: uuid() } },
    {
      method: "POST",
      path: "/api/projects/GONE/rename",
      body: { newCode: "ZENO", requestId: uuid() },
    },
    {
      method: "POST",
      path: "/api/projects/GONE/issues",
      body: { title: "Gone", requestId: uuid() },
    },
  ];

  for (const { method, path, body } of missing) {
    expect(await call(method, path, body), path).toEqual({
      status: 404,
      body: { error: "Project not found" },
    });
  }

  expect(
    await call("POST", "/api/projects/ACME/issues", {
      title: "Missing epic",
      epic: 99,
      requestId: uuid(),
    }),
  ).toEqual({ status: 404, body: { error: "Epic not found" } });
  expect(
    await call("PATCH", "/api/projects/ACME/issues/99", { title: "Missing", requestId: uuid() }),
  ).toEqual({ status: 404, body: { error: "Issue not found" } });
  expect(
    await call("POST", "/api/projects/ACME/issues/99/comments", {
      text: "Missing",
      requestId: uuid(),
    }),
  ).toEqual({ status: 404, body: { error: "Issue not found" } });

  // 409: a code, or a request id, that already belongs to something else.
  expect(
    await call("POST", "/api/projects", { code: "acme", title: "Again", requestId: uuid() }),
  ).toEqual({ status: 409, body: { error: "Project `ACME` already exists" } });
  expect(
    await call("POST", "/api/projects/ACME/rename", { newCode: "BETA", requestId: uuid() }),
  ).toEqual({ status: 409, body: { error: "Project `BETA` already exists" } });

  // A retired code is never handed out again, by a create or by another project's rename.
  await call("POST", "/api/projects/ACME/rename", { newCode: "ZENO", requestId: uuid() });

  expect(
    await call("POST", "/api/projects", { code: "ACME", title: "Reuse", requestId: uuid() }),
  ).toEqual({
    status: 409,
    body: { error: "Project code `ACME` was retired and cannot be reused" },
  });
  expect(
    await call("POST", "/api/projects/BETA/rename", { newCode: "ACME", requestId: uuid() }),
  ).toEqual({
    status: 409,
    body: { error: "Project code `ACME` was retired by another project" },
  });

  // A request id answers one kind of call: spending it on another is a conflict, not a second write.
  const spent = uuid();

  await call("POST", "/api/projects/ZENO/issues", { title: "One", requestId: spent });

  expect(
    await call("POST", "/api/projects/ZENO/issues/1/comments", {
      text: "Another kind",
      requestId: spent,
    }),
  ).toEqual({
    status: 409,
    body: { error: `The request \`${spent}\` already answered a \`create-issue\`` },
  });
});

it("sets a project's owner over HTTP, and answers 400, 404, 409 and an older object's 503", async () => {
  await trackerOn();

  await newProject("ACME");
  const owner = mintPublicId();
  const other = mintObjectSessionId();

  await newProject("BETA");

  for (const body of [
    {},
    { session: null },
    { requestId: uuid() },
    { session: 42, requestId: uuid() },
  ])
    expect(await call("PUT", "/api/projects/ACME/owner", body), JSON.stringify(body)).toEqual({
      status: 400,
      body: { error: "Expected { session: a session public id or null, requestId: UUID }" },
    });

  expect(await call("PUT", "/api/projects/ac/owner", { session: null, requestId: uuid() })).toEqual(
    { status: 400, body: { error: "Expected a project code of 3 to 6 letters A-Z" } },
  );

  for (const session of ["", "session-1", "123456789012", `session-${owner}`])
    expect(
      await call("PUT", "/api/projects/ACME/owner", { session, requestId: uuid() }),
      session,
    ).toMatchObject({ status: 400, body: { error: expect.stringMatching(/failed: session/) } });

  expect(
    await call("PUT", "/api/projects/GONE/owner", { session: owner, requestId: uuid() }),
  ).toEqual({ status: 404, body: { error: "Project not found" } });

  expect(
    await call("PUT", "/api/projects/ACME/owner", { session: owner, requestId: uuid() }),
  ).toEqual({
    status: 200,
    body: {
      project: {
        code: "ACME",
        title: "ACME work",
        description: null,
        ownerSession: owner,
        isGeneral: false,
        archived: false,
        createdAt: NOW,
        counts: { needsYou: 0, inReview: 0, done: 0 },
      },
    },
  });

  expect(
    (await call("GET", "/api/projects")).body.projects?.find((project) => project.code === "ACME")
      ?.ownerSession,
  ).toBe(owner);

  expect(
    (await call("GET", "/api/projects")).body.projects?.find((project) => project.code === "GEN")
      ?.isGeneral,
  ).toBe(true);
  expect(
    await call("PUT", "/api/projects/ACME/owner", { session: owner, requestId: uuid() }),
  ).toMatchObject({ status: 200, body: { project: { ownerSession: owner } } });

  expect(
    await call("PUT", "/api/projects/BETA/owner", { session: owner, requestId: uuid() }),
  ).toEqual({
    status: 409,
    body: { error: `Session \`${owner}\` already owns project \`ACME\`` },
  });

  expect(
    await call("PUT", "/api/projects/GEN/owner", { session: owner, requestId: uuid() }),
  ).toEqual({ status: 409, body: { error: "The general project cannot have an owner." } });

  expect(
    await call("PUT", "/api/projects/BETA/owner", { session: other, requestId: uuid() }),
  ).toMatchObject({ status: 200, body: { project: { ownerSession: other } } });
  await call("POST", "/api/projects/BETA/archive", { requestId: uuid() });

  expect(
    await call("PUT", "/api/projects/BETA/owner", { session: other, requestId: uuid() }),
  ).toEqual({ status: 409, body: { error: "Project `BETA` is archived; unarchive it first" } });

  expect(
    await call("PUT", "/api/projects/BETA/owner", { session: null, requestId: uuid() }),
  ).toMatchObject({ status: 200, body: { project: { archived: true, ownerSession: null } } });

  const requestId = uuid();

  const set = await call("PUT", "/api/projects/ACME/owner", {
    session: null,
    requestId,
  });

  expect(set.status).toBe(200);
  expect(set.body.project?.ownerSession).toBe(null);
  expect(await call("PUT", "/api/projects/ACME/owner", { session: other, requestId })).toEqual(set);

  expect(
    await call("POST", "/api/projects", {
      code: "GOLF",
      title: "Golf work",
      ownerSession: "session-1",
      requestId: uuid(),
    }),
  ).toMatchObject({ status: 400, body: { error: expect.stringMatching(/failed: ownerSession/) } });
  expect(
    await call("POST", "/api/projects", {
      code: "GOLF",
      title: "Golf work",
      ownerSession: other,
      requestId: uuid(),
    }),
  ).toMatchObject({ status: 201, body: { project: { ownerSession: other } } });

  vi.spyOn(Projects.prototype, "setProjectOwner").mockRejectedValueOnce(
    new Error('The RPC receiver does not implement "setProjectOwner".'),
  );

  expect(
    await call("PUT", "/api/projects/ACME/owner", { session: owner, requestId: uuid() }),
  ).toEqual({ status: 503, body: { error: UNAVAILABLE } });
  expect(
    (await call("GET", "/api/projects")).body.projects?.find((project) => project.code === "ACME")
      ?.ownerSession,
  ).toBe(null);
});

it("revokes the former owner's workers through current and retired codes on transfer", async () => {
  await trackerOn();
  const first = mintPublicId();
  const second = mintPublicId();
  const oldWorker = mintPublicId();
  const otherOldWorker = mintPublicId();
  const newWorker = mintPublicId();
  const fallback = mintPublicId();

  await newProject("ACME");
  expect(
    await call("PUT", "/api/projects/ACME/owner", { session: first, requestId: uuid() }),
  ).toMatchObject({ status: 200 });

  const write = async (actor: string, ancestors: string[], title: string) => {
    const target = await directory().issuesAccess({ actor, ancestors, write: true });

    if (!target.enabled) throw new Error("Tracker is off");

    return (
      await env.PROJECTS.getByName(target.objectName).createIssue(NOW, {
        title,
        author: actor,
        requestId: uuid(),
      })
    ).issue;
  };

  expect(await write(oldWorker, [first], "Already filed")).toMatchObject({ key: "ACME-1" });
  expect(await write(fallback, [], "Already in general")).toMatchObject({ code: "GEN" });
  expect(
    await call("POST", "/api/projects/ACME/rename", { newCode: "ACMES", requestId: uuid() }),
  ).toMatchObject({ status: 200 });
  expect(await write(otherOldWorker, [first], "Filed after rename")).toMatchObject({
    code: "ACMES",
  });

  const path = "/api/projects/ACMES/owner";
  const requestId = uuid();
  const transfer = await call("PUT", path, { session: second, requestId });

  expect(transfer).toMatchObject({ status: 200, body: { project: { ownerSession: second } } });

  const members = () =>
    inObject("projects", (sql) =>
      sql.exec("SELECT public_id, project, via FROM member ORDER BY public_id").toArray(),
    );

  expect(await members()).toEqual([{ public_id: fallback, project: "GEN", via: "general" }]);
  expect(
    await directory().issuesAccess({ actor: oldWorker, ancestors: [first], write: false }),
  ).toMatchObject({ code: "GEN" });
  expect(await write(oldWorker, [first], "Filed after transfer")).toMatchObject({ code: "GEN" });
  expect(await write(newWorker, [second], "Filed for new owner")).toMatchObject({ code: "ACMES" });
  expect(await call("GET", "/api/projects/ACME/issues/1")).toMatchObject({
    status: 200,
    body: { issue: { title: "Already filed", author: oldWorker } },
  });

  const beforeReplay = await members();

  expect(await call("PUT", path, { session: null, requestId })).toEqual(transfer);
  expect(await members()).toEqual(beforeReplay);
});

it("reads an older answer as the shape it is, refuses one it cannot, and answers 503 without the method", async () => {
  // A step-1 project answer carries no `objectName`, which no route here reads: a create or an
  // update answered that way still decodes, so a directory that never renamed is not an error.
  const olderProject = {
    code: "ACME",
    title: "Acme work",
    description: null,
    archivedAt: null,
    createdAt: NOW,
  };

  const decoded = Schema.decodeUnknownOption(ProjectAnswer)({ project: olderProject });

  expect(Option.isSome(decoded) && projectView(decoded.value.project)).toEqual({
    code: "ACME",
    title: "Acme work",
    description: null,
    ownerSession: null,
    archived: false,
    createdAt: NOW,
  });

  // A rename's answer without the revision the sync carries is not one this build can use.
  expect(Option.isNone(Schema.decodeUnknownOption(RenameAnswer)({ project: olderProject }))).toBe(
    true,
  );
  expect(
    Option.isNone(
      Schema.decodeUnknownOption(RenameAnswer)({
        project: { ...olderProject, objectName: "project-ACME" },
      }),
    ),
  ).toBe(true);

  await trackerOn();
  await newProject("ACME");

  // A rename answer naming something that is not a project object never reaches an object: the
  // route answers the app's 503 instead of reading another project's data.
  vi.spyOn(Projects.prototype, "renameProjectCode").mockResolvedValueOnce({
    project: {
      code: "ZENO",
      title: "Acme work",
      description: null,
      ownerSession: null,
      isGeneral: false,
      createdAt: NOW,
      archivedAt: null,
      objectName: "nonsense",
    },
    codeRevision: 1,
  });

  const setCode = vi.spyOn(Projects.prototype, "setCode");

  expect(
    await call("POST", "/api/projects/ACME/rename", { newCode: "ZENO", requestId: uuid() }),
  ).toEqual({ status: 503, body: { error: UNAVAILABLE } });

  // The guard is what stops it: no project object was addressed for the sync at all.
  expect(setCode).not.toHaveBeenCalled();

  // The same for an answer written before a rename carried its revision at all.
  vi.restoreAllMocks();

  // SAFETY: the answer a build before renames carried a revision is a project and no `codeRevision`
  // at all; the route must refuse it rather than sync with a revision it does not have.
  const olderRename = {
    project: {
      code: "ZENO",
      title: "Acme work",
      description: null,
      ownerSession: null,
      isGeneral: false,
      createdAt: NOW,
      archivedAt: null,
      objectName: "project-ACME",
    },
  } as never;

  vi.spyOn(Projects.prototype, "renameProjectCode").mockResolvedValueOnce(olderRename);

  expect(
    await call("POST", "/api/projects/ACME/rename", { newCode: "ZENO", requestId: uuid() }),
  ).toEqual({ status: 503, body: { error: UNAVAILABLE } });

  // A directory object from before `settings` existed: the switch routes say they cannot tell
  // (503), and the tracker's own routes read as off (the unmatched 404), exactly as the read routes
  // do. Nothing here leaves the tracker on.
  vi.restoreAllMocks();
  vi.spyOn(Projects.prototype, "settings").mockRejectedValue(
    new Error('The RPC receiver does not implement "settings".'),
  );
  vi.spyOn(Projects.prototype, "listProjects").mockRejectedValue(
    new Error('The RPC receiver does not implement "listProjects".'),
  );

  expect(await call("GET", "/api/settings/projects")).toEqual({
    status: 503,
    body: { error: UNAVAILABLE },
  });
  expect(await call("PUT", "/api/settings/projects", { enabled: true })).toEqual({
    status: 503,
    body: { error: UNAVAILABLE },
  });
  expect(
    (
      await request("POST", "/api/projects", {
        code: "BETA",
        title: "Beta work",
        requestId: uuid(),
      })
    ).status,
  ).toBe(404);

  // A project object from before the issue writes: a clean 503, never a 500 or a stack.
  vi.restoreAllMocks();
  await trackerOn();
  await newProject("BETA");
  vi.spyOn(Projects.prototype, "createIssue").mockRejectedValue(
    new Error('The RPC receiver does not implement "createIssue".'),
  );

  expect(
    await call("POST", "/api/projects/BETA/issues", { title: "An issue", requestId: uuid() }),
  ).toEqual({ status: 503, body: { error: UNAVAILABLE } });

  // A storage failure takes the same path, and its message never reaches the caller.
  vi.restoreAllMocks();
  vi.spyOn(Projects.prototype, "updateProject").mockRejectedValue(
    new Error("storage gone for ACME: internal detail"),
  );

  expect(await call("PATCH", "/api/projects/BETA", { title: "Hidden", requestId: uuid() })).toEqual(
    { status: 503, body: { error: UNAVAILABLE } },
  );
});

it("refuses a body past the app's cap before any tracker object is asked", async () => {
  await trackerOn();

  const { calls } = trackerCalls();

  const response = await SELF.fetch("https://worker/api/projects/ACME/issues", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      title: "A big one",
      description: "x".repeat(70_000),
      requestId: uuid(),
    }),
  });

  // The app's own `/api/*` cap (65,536 bytes, src/index.ts) refuses it, so the route never runs.
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ error: "Body exceeds 64 KiB" });
  expect(calls()).toEqual(NONE);
});

it("calls the directory and the project object exactly as many times as the contract says", async () => {
  const { calls, clear } = trackerCalls();

  // The switch starts off, so this PUT is the one that turns it on: it also files GEN.
  clear();

  expect((await call("PUT", "/api/settings/projects", { enabled: true })).status).toBe(200);
  expect(calls()).toEqual({ ...NONE, settings: 1, ensureGeneralProject: 1, setSettings: 1 });

  const cases: {
    readonly name: string;
    readonly method: string;
    readonly path: string;
    readonly body?: SentBody;
    readonly status: number;
    readonly calls: Partial<Record<TrackerMethod, number>>;
  }[] = [
    {
      name: "the switch, read",
      method: "GET",
      path: "/api/settings/projects",
      status: 200,
      calls: { listProjects: 1 },
    },
    {
      name: "the switch, already on",
      method: "PUT",
      path: "/api/settings/projects",
      body: { enabled: true },
      status: 200,
      calls: { settings: 1, ensureGeneralProject: 1, setSettings: 1 },
    },
    {
      name: "a project",
      method: "POST",
      path: "/api/projects",
      body: { code: "ACME", title: "Acme work", requestId: uuid() },
      status: 201,
      calls: { settings: 1, createProject: 1 },
    },
    {
      name: "a project update",
      method: "PATCH",
      path: "/api/projects/ACME",
      body: { title: "Acme product", requestId: uuid() },
      status: 200,
      calls: { settings: 1, updateProject: 1 },
    },
    {
      name: "an issue",
      method: "POST",
      path: "/api/projects/ACME/issues",
      body: { title: "An issue", requestId: uuid() },
      status: 201,
      calls: { settings: 1, resolve: 1, createIssue: 1 },
    },
    {
      name: "an issue update",
      method: "PATCH",
      path: "/api/projects/ACME/issues/1",
      body: { title: "An issue, retitled", requestId: uuid() },
      status: 200,
      calls: { settings: 1, resolve: 1, ownerUpdateIssue: 1 },
    },
    {
      name: "a comment",
      method: "POST",
      path: "/api/projects/ACME/issues/1/comments",
      body: { text: "A comment", requestId: uuid() },
      status: 201,
      calls: { settings: 1, resolve: 1, ownerReply: 1 },
    },
    {
      name: "a re-arm the object refuses",
      method: "POST",
      path: "/api/projects/ACME/issues/1/comments/1/rearm",
      body: { requestId: uuid() },
      status: 409,
      calls: { settings: 1, resolve: 1, ownerReplyRetry: 1 },
    },
    {
      name: "an archive",
      method: "POST",
      path: "/api/projects/ACME/archive",
      body: { requestId: uuid() },
      status: 200,
      calls: { settings: 1, archiveProject: 1 },
    },
    {
      name: "an unarchive",
      method: "POST",
      path: "/api/projects/ACME/unarchive",
      body: { requestId: uuid() },
      status: 200,
      calls: { settings: 1, unarchiveProject: 1 },
    },
    {
      name: "an owner",
      method: "PUT",
      path: "/api/projects/ACME/owner",
      body: { session: mintPublicId(), requestId: uuid() },
      status: 200,
      calls: { settings: 1, setProjectOwner: 1 },
    },
    {
      name: "a rename, with its sync",
      method: "POST",
      path: "/api/projects/ACME/rename",
      body: { newCode: "ZENO", requestId: uuid() },
      status: 200,
      calls: { settings: 1, renameProjectCode: 1, setCode: 1 },
    },
    {
      name: "a body the route refuses",
      method: "POST",
      path: "/api/projects",
      body: { code: "ACME" },
      status: 400,
      calls: { settings: 1 },
    },
    {
      name: "a code the object refuses",
      method: "POST",
      path: "/api/projects",
      body: { code: "AB", title: "Short", requestId: uuid() },
      status: 400,
      calls: { settings: 1, createProject: 1 },
    },
    {
      name: "a write while off",
      method: "PUT",
      path: "/api/settings/projects",
      body: { enabled: false },
      status: 200,
      calls: { settings: 1, setSettings: 1 },
    },
    {
      name: "a tracker route while off",
      method: "POST",
      path: "/api/projects/ZENO/issues",
      body: { title: "Gone", requestId: uuid() },
      status: 404,
      calls: { settings: 1 },
    },
  ];

  for (const one of cases) {
    clear();

    const response = await request(one.method, one.path, one.body);

    expect(response.status, one.name).toBe(one.status);
    expect(calls(), one.name).toEqual({ ...NONE, ...one.calls });
  }
});
