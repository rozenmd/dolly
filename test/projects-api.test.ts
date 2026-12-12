import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { projectObjectName, Projects } from "../src/projects";
import {
  IssuePageAnswer,
  issuePageViews,
  issueThreadViews,
  projectViews,
  ProjectsAnswer,
  ThreadAnswer,
  trackerSwitch,
} from "../src/projects-routes";
import { headers, signIn } from "./session";

const NOW = 1_700_000_000_000;

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName("projects");

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

function inObject<T>(name: string, run: (sql: SqlStorage) => T) {
  return runInDurableObject(env.PROJECTS.getByName(name), (_instance, state) =>
    run(state.storage.sql),
  );
}

function tables(name: string) {
  return inObject(name, (sql) =>
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name),
  );
}

function count(sql: SqlStorage, table: string) {
  return sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).toArray()[0]?.count;
}

async function trackerOn() {
  await directory().setSettings({ enabled: true });
}

const api = (path = "") => SELF.fetch(`https://worker/api/projects${path}`, { headers });

type Body = {
  error?: string;
  projects?: {
    code: string;
    title: string;
    description: string | null;
    archived: boolean;
    createdAt: number;
    counts?: { needsYou: number; inReview: number; done: number };
  }[];
  code?: string;
  issues?: { number: number; code: string; key: string; status: string; updatedAt: number }[];
  counts?: { needsYou: number; inReview: number; done: number; epics: number };
  nextCursor?: string | null;
  issue?: { number: number; code: string; key: string; epicNumber: number | null; title: string };
  comments?: { id: number; body: string }[];
  pulls?: {
    repository: string;
    number: number;
    url: string | null;
    state: string | null;
    title: string | null;
    checkedAt: number | null;
  }[];
  nextCommentId?: number | null;
};

async function read(path = ""): Promise<{ status: number; body: Body }> {
  const response = await api(path);

  // SAFETY: every field `Body` names is one the route's own answer schema carries (see the schemas
  // in src/projects-routes.ts); a response that is not that shape fails the assertions below
  // rather than passing silently.
  return { status: response.status, body: (await response.json()) as Body };
}

async function newProject(code: string, title = `${code} work`) {
  return (await directory().createProject(NOW, { code, title, requestId: uuid() })).project;
}

async function newIssue(code: string, title: string, at = NOW) {
  return (await projectObject(code).createIssue(at, { title, author: "owner", requestId: uuid() }))
    .issue;
}

beforeEach(signIn);

beforeEach(async () => {
  await directory().setSettings({ enabled: false });
});

afterEach(() => vi.restoreAllMocks());

it("bootstraps GEN when a fresh resolve asks for it while enabled", async () => {
  await trackerOn();

  expect(await read("/GEN/issues")).toEqual({
    status: 200,
    body: {
      code: "GEN",
      issues: [],
      counts: { needsYou: 0, inReview: 0, done: 0, epics: 0 },
      nextCursor: null,
    },
  });
});

it("answers exactly what an unmatched path answers, from one directory call, while the switch is off", async () => {
  const listProjects = vi.spyOn(Projects.prototype, "listProjects");
  const settings = vi.spyOn(Projects.prototype, "settings");
  const resolve = vi.spyOn(Projects.prototype, "resolve");
  const listIssues = vi.spyOn(Projects.prototype, "listIssues");
  const getIssue = vi.spyOn(Projects.prototype, "getIssue");

  const unmatched = await SELF.fetch("https://worker/api/no-such-route", { headers });
  const unmatchedBody = await unmatched.text();

  for (const path of [
    "",
    "?archived=yes",
    "/ACME/issues",
    "/ACME/issues/1",
    "/ab/issues",
    "/ACME/issues/0",
  ]) {
    const response = await api(path);

    expect(response.status, path).toBe(unmatched.status);
    expect(response.statusText, path).toBe(unmatched.statusText);
    expect(response.headers.get("content-type"), path).toBe(unmatched.headers.get("content-type"));
    expect(response.headers.get("cache-control"), path).toBe(
      unmatched.headers.get("cache-control"),
    );
    expect(await response.text(), path).toBe(unmatchedBody);
  }

  expect(listProjects).toHaveBeenCalledTimes(2);
  expect(settings).toHaveBeenCalledTimes(4);
  expect([resolve, listIssues, getIssue].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);

  expect(await tables(projectObjectName("ACME"))).toEqual([]);

  expect(await inObject("projects", (sql) => count(sql, "meta"))).toBe(2);
});

it("keeps the unmatched-path 404 when the list itself fails on a tracker that is off", async () => {
  const unmatched = await SELF.fetch("https://worker/api/no-such-route", { headers });
  const unmatchedBody = await unmatched.text();

  vi.spyOn(Projects.prototype, "listProjects").mockRejectedValueOnce(new Error("storage gone"));

  const off = await api("");

  expect(off.status).toBe(unmatched.status);
  expect(await off.text()).toBe(unmatchedBody);

  await trackerOn();
  vi.spyOn(Projects.prototype, "listProjects").mockRejectedValueOnce(new Error("storage gone"));

  expect(await read()).toEqual({
    status: 503,
    body: { error: "The issue tracker is unavailable right now" },
  });
});

it("requires the owner's sign-in on every tracker route", async () => {
  for (const path of ["", "/ACME/issues", "/ACME/issues/1"]) {
    const response = await SELF.fetch(`https://worker/api/projects${path}`);

    expect(response.status, path).toBe(401);
    expect(await response.json(), path).toEqual({ error: "Sign in with GitHub" });
  }
});

it("lists projects, hiding an archived one unless the query asks for it", async () => {
  await newProject("ACME", "Acme work");
  await newProject("BETA", "Beta work");
  await directory().archiveProject(NOW, { code: "BETA", requestId: uuid() });

  await trackerOn();

  expect(await read()).toEqual({
    status: 200,
    body: {
      projects: [
        {
          code: "ACME",
          title: "Acme work",
          description: null,
          ownerSession: null,
          isGeneral: false,
          archived: false,
          createdAt: NOW,
          counts: { needsYou: 0, inReview: 0, done: 0 },
        },
        {
          code: "GEN",
          title: "General",
          description: null,
          ownerSession: null,
          isGeneral: true,
          archived: false,
          createdAt: expect.any(Number),
          counts: { needsYou: 0, inReview: 0, done: 0 },
        },
      ],
    },
  });

  expect(await read("?archived=1")).toEqual({
    status: 200,
    body: {
      projects: [
        {
          code: "ACME",
          title: "Acme work",
          description: null,
          ownerSession: null,
          isGeneral: false,
          archived: false,
          createdAt: NOW,
          counts: { needsYou: 0, inReview: 0, done: 0 },
        },
        {
          code: "BETA",
          title: "Beta work",
          description: null,
          ownerSession: null,
          isGeneral: false,
          archived: true,
          createdAt: NOW,
          counts: { needsYou: 0, inReview: 0, done: 0 },
        },
        {
          code: "GEN",
          title: "General",
          description: null,
          ownerSession: null,
          isGeneral: true,
          archived: false,
          createdAt: expect.any(Number),
          counts: { needsYou: 0, inReview: 0, done: 0 },
        },
      ],
    },
  });

  expect((await read("?archived=0")).body.projects?.map((project) => project.code)).toEqual([
    "ACME",
    "GEN",
  ]);
  expect(await read("?archived=yes")).toEqual({
    status: 400,
    body: { error: "Expected archived=1" },
  });

  expect(await read("/ACME/issues")).toEqual({
    status: 200,
    body: {
      code: "ACME",
      issues: [],
      counts: { needsYou: 0, inReview: 0, done: 0, epics: 0 },
      nextCursor: null,
    },
  });

  expect(
    (await directory().listProjects({ includeArchived: true })).projects.map(
      (project) => project.code,
    ),
  ).toEqual(["ACME", "BETA", "GEN"]);
});

it("pages issues with its cursor, with no duplicate while one is updated between pages", async () => {
  await newProject("ACME");

  for (let index = 0; index < 5; index++) await newIssue("ACME", `Issue ${index}`, NOW + index);

  await trackerOn();

  const first = await read("/ACME/issues?limit=2");

  expect(first.status).toBe(200);
  expect(first.body.code).toBe("ACME");
  expect(first.body.issues?.map((issue) => issue.key)).toEqual(["ACME-5", "ACME-4"]);
  expect(first.body.counts).toEqual({ needsYou: 0, inReview: 5, done: 0, epics: 0 });

  const cursor = first.body.nextCursor ?? "";

  expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(() => JSON.parse(cursor)).toThrow();

  await projectObject("ACME").addComment(NOW + 100, {
    itemKind: "issue",
    itemNumber: 5,
    body: "More detail",
    author: "owner",
    requestId: uuid(),
  });

  const seen = [...(first.body.issues ?? [])];
  let next: string | null = cursor;

  while (next !== null) {
    const page = await read(`/ACME/issues?limit=2&cursor=${encodeURIComponent(next)}`);

    expect(page.status).toBe(200);
    expect(page.body.code).toBe("ACME");
    seen.push(...(page.body.issues ?? []));
    next = page.body.nextCursor ?? null;
  }

  expect(seen.map((issue) => issue.number)).toEqual([5, 4, 3, 2, 1]);
  expect(new Set(seen.map((issue) => issue.number)).size).toBe(5);

  await projectObject("ACME").updateIssue(NOW + 200, {
    number: 1,
    status: "needs you",
    by: "owner",
    comment: "Need a decision",
    requestId: uuid(),
  });

  const filtered = await read("/ACME/issues?status=needs-you");

  expect(filtered.body.issues?.map((issue) => issue.key)).toEqual(["ACME-1"]);
  expect(filtered.body.counts).toEqual({ needsYou: 1, inReview: 4, done: 0, epics: 0 });
});

it("misses an issue that gains activity between pages, which the next fresh load shows", async () => {
  await newProject("ACME");

  for (let index = 1; index <= 3; index++) await newIssue("ACME", `Issue ${index}`, NOW + index);

  await trackerOn();

  const first = await read("/ACME/issues?limit=1");

  expect(first.body.issues?.map((issue) => issue.key)).toEqual(["ACME-3"]);

  await projectObject("ACME").addComment(NOW + 100, {
    itemKind: "issue",
    itemNumber: 1,
    body: "Activity",
    author: "owner",
    requestId: uuid(),
  });

  const second = await read(
    `/ACME/issues?limit=1&cursor=${encodeURIComponent(first.body.nextCursor ?? "")}`,
  );

  expect(second.body.issues?.map((issue) => issue.key)).toEqual(["ACME-2"]);
  expect(second.body.nextCursor).toBeNull();

  const fresh = await read("/ACME/issues?limit=1");

  expect(fresh.body.issues?.map((issue) => issue.key)).toEqual(["ACME-1"]);
});

it("answers 50 issues by default and never more than 100 of them", async () => {
  await newProject("ACME");

  await projectObject("ACME").describe();
  await inObject(projectObjectName("ACME"), (sql) => {
    for (let number = 1; number <= 101; number++)
      sql.exec(
        `INSERT INTO issue (number, title, status, author, created_at, updated_at)
         VALUES (?, ?, 'in review', 'owner', ?, ?)`,
        number,
        `Issue ${number}`,
        NOW,
        NOW,
      );
  });

  await trackerOn();

  const byDefault = await read("/ACME/issues");

  expect(byDefault.body.issues).toHaveLength(50);
  expect(byDefault.body.issues?.[0]?.number).toBe(101);
  expect(byDefault.body.nextCursor).toEqual(expect.any(String));

  const clamped = await read("/ACME/issues?limit=1000");

  expect(clamped.status).toBe(200);
  expect(clamped.body.issues).toHaveLength(100);
  expect(clamped.body.nextCursor).toEqual(expect.any(String));

  expect(await read("/ACME/issues?limit=0")).toEqual({
    status: 400,
    body: { error: "Expected a limit of at least 1 (it is clamped at 100)" },
  });
});

it("finds a renamed project by its retired code and answers the current one", async () => {
  await newProject("ACME");
  await newIssue("ACME", "First issue");

  const renamed = await directory().renameProjectCode(NOW + 10, {
    code: "ACME",
    newCode: "ZENO",
    requestId: uuid(),
  });

  await projectObject("ACME").setCode(NOW + 11, {
    code: "ZENO",
    revision: renamed.codeRevision,
    requestId: uuid(),
  });

  await trackerOn();

  expect(await read("/ZENO/issues")).toMatchObject({
    status: 200,
    body: { code: "ZENO", issues: [{ key: "ZENO-1" }] },
  });

  expect(await read("/ACME/issues")).toMatchObject({
    status: 200,
    body: { code: "ZENO", issues: [{ key: "ZENO-1" }] },
  });

  expect(await read("/ACME/issues/1")).toMatchObject({
    status: 200,
    body: { code: "ZENO", issue: { number: 1, key: "ZENO-1" } },
  });

  expect((await read()).body.projects?.map((project) => project.code)).toEqual(["GEN", "ZENO"]);
});

it("answers one current code even before a rename is synced to the project object", async () => {
  await newProject("ACME");
  await newIssue("ACME", "First issue");

  await directory().renameProjectCode(NOW + 10, {
    code: "ACME",
    newCode: "ZENO",
    requestId: uuid(),
  });

  expect(await projectObject("ACME").describe()).toMatchObject({ code: "ACME" });

  await trackerOn();

  expect(await read("/ACME/issues")).toEqual({
    status: 200,
    body: {
      code: "ZENO",
      issues: [expect.objectContaining({ code: "ZENO", key: "ZENO-1" })],
      counts: { needsYou: 0, inReview: 1, done: 0, epics: 0 },
      nextCursor: null,
    },
  });

  expect(await read("/ACME/issues/1")).toMatchObject({
    status: 200,
    body: { code: "ZENO", issue: { code: "ZENO", key: "ZENO-1" } },
  });
});

it("keeps an archived project's issues readable, and lists it only when asked", async () => {
  await newProject("ACME", "Acme work");
  await newIssue("ACME", "Still here");
  await directory().archiveProject(NOW, { code: "ACME", requestId: uuid() });

  await trackerOn();

  expect((await read()).body.projects?.map((project) => project.code)).toEqual(["GEN"]);
  expect(await read("?archived=1")).toEqual({
    status: 200,
    body: {
      projects: [
        {
          code: "ACME",
          title: "Acme work",
          description: null,
          ownerSession: null,
          isGeneral: false,
          archived: true,
          createdAt: NOW,
          counts: { needsYou: 0, inReview: 1, done: 0 },
        },
        {
          code: "GEN",
          title: "General",
          description: null,
          ownerSession: null,
          isGeneral: true,
          archived: false,
          createdAt: expect.any(Number),
          counts: { needsYou: 0, inReview: 0, done: 0 },
        },
      ],
    },
  });

  expect(await read("/ACME/issues")).toMatchObject({
    status: 200,
    body: { code: "ACME", issues: [{ key: "ACME-1" }] },
  });
  expect((await read("/ACME/issues/1")).status).toBe(200);
});

it("answers one issue with its comments, its epic number and its linked pulls", async () => {
  await newProject("ACME");

  await projectObject("ACME").describe();
  await inObject(projectObjectName("ACME"), (sql) => {
    sql.exec(
      `INSERT INTO epic (number, title, author, created_at, updated_at)
       VALUES (1, 'An epic', 'owner', ?, ?)`,
      NOW,
      NOW,
    );
    sql.exec("INSERT INTO seq (name, value) VALUES ('item', 1)");
  });

  const { issue } = await projectObject("ACME").createIssue(NOW + 1, {
    title: "The export drops the last row",
    description: "Reproduced twice.",
    epicNumber: 1,
    author: "owner",
    requestId: uuid(),
  });

  for (const [index, body] of ["one", "two"].entries())
    await projectObject("ACME").addComment(NOW + 2 + index, {
      itemKind: "issue",
      itemNumber: issue.number,
      body,
      author: "owner",
      requestId: uuid(),
    });

  await inObject(projectObjectName("ACME"), (sql) =>
    sql.exec(
      `INSERT INTO issue_pull (issue_number, repository, number, url, state, title, checked_at)
       VALUES (?, 'acme/example', 12, 'https://example.test/acme/example/12', 'open', 'A pull', ?)`,
      issue.number,
      NOW,
    ),
  );

  await trackerOn();

  const thread = await read(`/ACME/issues/${issue.number}`);

  expect(thread.status).toBe(200);
  expect(thread.body.code).toBe("ACME");
  expect(thread.body.issue).toMatchObject({
    number: issue.number,
    key: `ACME-${issue.number}`,
    epicNumber: 1,
    title: "The export drops the last row",
  });
  expect(thread.body.comments?.map((comment) => comment.body)).toEqual(["one", "two"]);

  expect(thread.body.pulls).toEqual([
    {
      repository: "acme/example",
      number: 12,
      url: "https://example.test/acme/example/12",
      state: "open",
      title: "A pull",
      checkedAt: NOW,
    },
  ]);
  expect(thread.body.nextCommentId).toBeNull();

  await inObject(projectObjectName("ACME"), (sql) => {
    for (let index = 3; index <= 53; index++)
      sql.exec(
        `INSERT INTO comment (item_kind, item_number, body, author, created_at)
         VALUES ('issue', ?, ?, 'owner', ?)`,
        issue.number,
        `Comment ${index}`,
        NOW + index,
      );
  });

  const paged = await read(`/ACME/issues/${issue.number}`);

  expect(paged.body.comments).toHaveLength(50);
  expect(paged.body.nextCommentId).toBe(paged.body.comments?.at(-1)?.id);
});

it("refuses bad input with a 400 and a missing project or issue with a 404", async () => {
  await newProject("ACME");
  await newIssue("ACME", "Only issue");

  await trackerOn();

  const badCursor = btoa(JSON.stringify({ updatedAt: -1, number: 1 }));

  for (const path of [
    "/ab/issues",
    "/ABCDEFG/issues",
    "/A1C/issues",
    "/ACME/issues/0",
    "/ACME/issues/abc",
    "/ACME/issues/1.5",
    "/ACME/issues/99999999999999999999",
    "/ACME/issues?status=blocked",
    "/ACME/issues?status=needs%20you",
    "/ACME/issues?limit=abc",
    "/ACME/issues?limit=1.5",
    "/ACME/issues?cursor=not-a-cursor",
    `/ACME/issues?cursor=${encodeURIComponent(badCursor)}`,
    `/ACME/issues?cursor=${encodeURIComponent(btoa("null"))}`,
  ]) {
    const { status, body } = await read(path);

    expect(status, path).toBe(400);
    expect(Object.keys(body), path).toEqual(["error"]);
  }

  expect(await read("/GONE/issues")).toEqual({ status: 404, body: { error: "Project not found" } });
  expect(await read("/GONE/issues/1")).toEqual({
    status: 404,
    body: { error: "Project not found" },
  });

  expect((await read("/GONE/issues/0")).status).toBe(400);

  expect(await read("/ACME/issues/99")).toEqual({
    status: 404,
    body: { error: "Issue not found" },
  });
});

it("reads without writing: a GET creates no project, issue, comment or request row", async () => {
  await newProject("ACME");
  await newIssue("ACME", "An issue");

  await trackerOn();

  await directory().listProjects({});

  const counts = async () => ({
    projects: await inObject("projects", (sql) => count(sql, "project")),
    settings: await inObject("projects", (sql) => count(sql, "meta")),
    projectRequests: await inObject(projectObjectName("ACME"), (sql) => count(sql, "request")),
    issues: await inObject(projectObjectName("ACME"), (sql) => count(sql, "issue")),
    comments: await inObject(projectObjectName("ACME"), (sql) => count(sql, "comment")),
  });

  const before = await counts();

  expect((await read()).status).toBe(200);
  expect((await read("/ACME/issues")).status).toBe(200);
  expect((await read("/ACME/issues/1")).status).toBe(200);

  expect(await counts()).toEqual(before);
});

it("reads an older answer as the shape it is, and refuses one it cannot read as a 503", async () => {
  await expect(trackerSwitch(() => Promise.resolve({}))).resolves.toBe(false);
  await expect(
    trackerSwitch(() =>
      Promise.reject(new Error('The RPC receiver does not implement "settings".')),
    ),
  ).resolves.toBe(false);
  await expect(trackerSwitch(() => Promise.resolve({ enabled: true }))).resolves.toBe(true);

  const olderList = Schema.decodeUnknownOption(ProjectsAnswer)({ projects: [] });

  expect(Option.isSome(olderList) && olderList.value.enabled !== true).toBe(true);

  const older = {
    projects: [
      { code: "ACME", title: "Acme work", description: null, archivedAt: null, createdAt: NOW },
      {
        code: "BETA",
        title: "Beta work",
        description: "The old one",
        archivedAt: NOW,
        createdAt: NOW,
      },
    ],
  };

  expect(projectViews(older, false)).toEqual([
    {
      code: "ACME",
      title: "Acme work",
      description: null,
      ownerSession: null,
      archived: false,
      createdAt: NOW,
    },
  ]);
  expect(projectViews(older, true).map((project) => project.archived)).toEqual([false, true]);

  expect(issuePageViews({ issues: [] }, "ACME")).toEqual({ issues: [], nextCursor: null });

  await newProject("ACME");

  const { issue } = await projectObject("ACME").createIssue(NOW, {
    title: "An issue",
    author: "owner",
    requestId: uuid(),
  });

  const answered = await projectObject("ACME").getIssue({ number: issue.number });

  expect(issueThreadViews({ issue: answered.issue, comments: answered.comments }, "ACME")).toEqual({
    issue: answered.issue,
    comments: answered.comments,
    pulls: [],
    nextCommentId: null,
  });

  expect(Option.isNone(Schema.decodeUnknownOption(ProjectsAnswer)(null))).toBe(true);
  expect(
    Option.isNone(Schema.decodeUnknownOption(ProjectsAnswer)({ projects: [{ code: 42 }] })),
  ).toBe(true);
  expect(Option.isNone(Schema.decodeUnknownOption(IssuePageAnswer)({ issues: "none" }))).toBe(true);
  expect(Option.isNone(Schema.decodeUnknownOption(ThreadAnswer)({ comments: [] }))).toBe(true);

  await inObject("projects", (sql) =>
    sql.exec("UPDATE project SET object_name = 'nonsense' WHERE code = 'ACME'"),
  );
  await trackerOn();

  expect(await read("/ACME/issues")).toEqual({
    status: 503,
    body: { error: "The issue tracker is unavailable right now" },
  });
});
