import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import { projectObjectName, type Projects } from "../src/projects";
import { headers, signIn } from "./session";

/**
 * Epics, linked pull requests and the project list's counts (src/projects.ts and
 * src/projects-routes.ts), against real Durable Objects, real SQLite storage and the real Worker
 * entry: the directory named `projects`, one object per project named `project-<CODE>`.
 *
 * An epic's status is derived from its issues at every read and never stored; a pull request link
 * is the `owner/repository` and number a caller names, with no GitHub call; the directory's per
 * project counts are the badge's source, reported by the project object after each issue write and
 * repaired from `describe` for a project it never heard from. The last tests seed the shapes an
 * earlier build left (a row with no counts, an epic row, a link with null metadata, a stored answer
 * without an epic) and check that they still read.
 */

const NOW = 1_700_000_000_000;
const LATER = NOW + 1_000;

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName("projects");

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

async function trackerOn() {
  await directory().setSettings({ enabled: true });
}

async function newProject(code = "ACME") {
  return (
    await directory().createProject(NOW, {
      code,
      title: `${code} work`,
      requestId: uuid(),
    })
  ).project;
}

/** The fields a create call can be given on top of its title, author and request id. */
type Extra = {
  description?: string;
  status?: "needs you" | "in review" | "done";
  comment?: string;
  epicNumber?: number;
};

async function newIssue(code: string, title: string, at = NOW, extra: Extra = {}) {
  return (
    await projectObject(code).createIssue(at, {
      title,
      author: "owner",
      requestId: uuid(),
      ...extra,
    })
  ).issue;
}

async function newEpic(code: string, title: string, at = NOW, description?: string) {
  return (
    await projectObject(code).createEpic(at, {
      title,
      author: "owner",
      requestId: uuid(),
      ...(description !== undefined && { description }),
    })
  ).epic;
}

function link(code: string, issue: number, repository: string, pull: number, at = NOW) {
  return projectObject(code).linkPull(at, {
    number: issue,
    repository,
    pullNumber: pull,
    requestId: uuid(),
  });
}

/** A JSON body as a test spells it: the fields a route reads, and ones it must ignore. */
type SentBody = { readonly [field: string]: string | number | boolean | null | undefined };

/** One tracker request, signed in as the owner, with a JSON body when it carries one. */
function request(method: string, path: string, body?: SentBody) {
  if (body === undefined)
    return SELF.fetch(`https://worker${path}`, { method, headers: { ...headers } });

  return SELF.fetch(`https://worker${path}`, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

type Body = {
  error?: string;
  code?: string;
  project?: { code: string; counts?: { needsYou: number; inReview: number; done: number } };
  projects?: {
    code: string;
    counts?: { needsYou: number; inReview: number; done: number };
  }[];
  epic?: {
    number: number;
    code: string;
    key: string;
    title: string;
    description: string | null;
    status: string;
    counts: { issues: number; done: number };
  };
  epics?: { number: number; status: string; counts: { issues: number; done: number } }[];
  nextCursor?: string | null;
  nextCommentId?: number | null;
  comments?: { id: number; itemKind: string; body: string }[];
  issue?: { number: number; epicNumber: number | null };
  comment?: { id: number; body: string } | null;
  pulls?: {
    repository: string;
    number: number;
    url: string | null;
    state: string | null;
    title: string | null;
    checkedAt: number | null;
  }[];
  removed?: boolean;
};

async function api(method: string, path: string, body?: SentBody) {
  const response = await request(method, `/api/projects${path}`, body);

  // SAFETY: every field `Body` names is one these routes answer with (the schemas in
  // src/projects-routes.ts); a response of another shape fails the assertions that read it.
  return { status: response.status, body: (await response.json()) as Body };
}

beforeEach(signIn);

beforeEach(async () => {
  await directory().setSettings({ enabled: false });
});

it("numbers epics from the sequence issues share and derives their status from their issues", async () => {
  await newProject();

  const issue = await newIssue("ACME", "First issue");
  const epic = await newEpic("ACME", "The export epic", LATER, "Everything about exports");

  // One sequence: the issue took 1, so the epic is 2 and no item is both.
  expect(issue.number).toBe(1);
  expect(epic).toMatchObject({
    number: 2,
    code: "ACME",
    key: "ACME-2",
    title: "The export epic",
    description: "Everything about exports",
    status: "needs you",
    counts: { issues: 0, done: 0 },
  });

  // An issue joins the epic; its status folds into the epic's at read time.
  await projectObject("ACME").updateIssue(LATER + 1, {
    number: 1,
    epicNumber: 2,
    status: "in review",
    by: "owner",
    requestId: uuid(),
  });

  await expect(projectObject("ACME").getEpic({ number: 2 })).resolves.toMatchObject({
    epic: { status: "in review", counts: { issues: 1, done: 0 } },
  });

  const second = await newIssue("ACME", "Second issue", LATER + 2, {
    epicNumber: 2,
    status: "done",
  });

  await expect(projectObject("ACME").getEpic({ number: 2 })).resolves.toMatchObject({
    epic: { status: "in review", counts: { issues: 2, done: 1 } },
  });

  // Moving the last open issue to done makes the whole epic done.
  await projectObject("ACME").updateIssue(LATER + 3, {
    number: 1,
    status: "done",
    by: "owner",
    requestId: uuid(),
  });

  await expect(projectObject("ACME").getEpic({ number: 2 })).resolves.toMatchObject({
    epic: { status: "done", counts: { issues: 2, done: 2 } },
  });

  // Back to needs you: one issue asks the person for something, so the epic does too.
  await projectObject("ACME").updateIssue(LATER + 4, {
    number: second.number,
    status: "needs you",
    comment: "Which columns?",
    by: "owner",
    requestId: uuid(),
  });

  await expect(projectObject("ACME").getEpic({ number: 2 })).resolves.toMatchObject({
    epic: { status: "needs you", counts: { issues: 2, done: 1 } },
  });

  // An issue may leave its epic (null clears the membership), and the counts follow.
  await projectObject("ACME").updateIssue(LATER + 5, {
    number: second.number,
    epicNumber: null,
    by: "owner",
    requestId: uuid(),
  });

  await expect(projectObject("ACME").getEpic({ number: 2 })).resolves.toMatchObject({
    epic: { status: "done", counts: { issues: 1, done: 1 } },
  });

  // Moving an issue to an epic that does not exist is refused like any missing item.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.updateIssue(LATER + 6, {
        number: 1,
        epicNumber: 99,
        by: "owner",
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/Epic `ACME-99` was not found/);
});

it("updates and comments on an epic, and replays an idempotent call", async () => {
  await newProject();
  const epic = await newEpic("ACME", "Original", NOW, "Before");

  const requestId = uuid();

  const first = await projectObject("ACME").createEpic(LATER, {
    title: "Second",
    author: "owner",
    requestId,
  });

  await expect(
    projectObject("ACME").createEpic(LATER + 1, { title: "Different", author: "owner", requestId }),
  ).resolves.toEqual(first);

  const updated = await projectObject("ACME").updateEpic(LATER + 2, {
    number: epic.number,
    title: "Renamed",
    description: null,
    comment: "Renaming it",
    by: "owner",
    requestId: uuid(),
  });

  expect(updated.epic).toMatchObject({ title: "Renamed", description: null });
  expect(updated.comment).toMatchObject({ itemKind: "epic", itemNumber: epic.number });

  const thread = await projectObject("ACME").getEpic({ number: epic.number, limit: 1 });

  expect(thread.comments.map((comment) => comment.body)).toEqual(["Renaming it"]);
  expect(thread.nextAfter).toBeNull();

  const comment = await projectObject("ACME").addComment(LATER + 3, {
    itemKind: "epic",
    itemNumber: epic.number,
    body: "A second comment",
    author: "owner",
    requestId: uuid(),
  });

  expect(comment.comment.itemKind).toBe("epic");

  const paged = await projectObject("ACME").getEpic({ number: epic.number, limit: 1 });

  expect(paged.comments.map((entry) => entry.body)).toEqual(["Renaming it"]);
  // The cursor is the last comment this page returned, not the first it left out.
  expect(paged.nextAfter).toBe(paged.comments[0]?.id);

  const rest = await projectObject("ACME").getEpic({
    number: epic.number,
    after: paged.nextAfter ?? undefined,
  });

  expect(rest.comments.map((entry) => entry.body)).toEqual(["A second comment"]);
  expect(rest.nextAfter).toBeNull();

  // An epic's status is never a field a caller can set: a body that names one is stripped like any
  // field the call does not have, and the answer still folds the status from the issues (none, so
  // needs you).
  // SAFETY: what the RPC receives is a JSON body, not a typed value; an unknown field is exactly
  // what a newer caller would send, and the object must ignore it rather than let it decide.
  const withStatus = await projectObject("ACME").updateEpic(LATER + 4, {
    number: epic.number,
    status: "done",
    by: "owner",
    requestId: uuid(),
  } as never);

  expect(withStatus.epic.status).toBe("needs you");
});

it("pages epics newest first, with the last epic number as the cursor", async () => {
  await newProject();

  const one = await newEpic("ACME", "One", NOW);
  const two = await newEpic("ACME", "Two", NOW + 1);
  const three = await newEpic("ACME", "Three", NOW + 2);

  const first = await projectObject("ACME").listEpics({ limit: 2 });

  expect(first.epics.map((epic) => epic.number)).toEqual([three.number, two.number]);
  expect(first.nextAfter).toBe(two.number);

  const second = await projectObject("ACME").listEpics({
    limit: 2,
    after: first.nextAfter ?? undefined,
  });

  expect(second.epics.map((epic) => epic.number)).toEqual([one.number]);
  expect(second.nextAfter).toBeNull();
});

it("links owner/repo#number pull requests with a validated shape and a bound of twenty", async () => {
  await newProject();
  const issue = await newIssue("ACME", "With pulls");

  const linked = await link("ACME", issue.number, "Owner/Repo", 12);

  // The repository is stored lower-case (GitHub names are case-insensitive) and nothing is
  // fetched: the read-back fields stay null until a later step fills them.
  expect(linked.pulls).toEqual([
    { repository: "owner/repo", number: 12, url: null, state: null, title: null, checkedAt: null },
  ]);

  // Linking the same pull request again is one link, not two.
  await expect(link("ACME", issue.number, "owner/repo", 12, LATER)).resolves.toMatchObject({
    pulls: [{ repository: "owner/repo", number: 12 }],
  });

  for (const repository of ["no-slash", "a/b/c", "", "x".repeat(102) + "/y"])
    await expect(
      call(projectObjectName("ACME"), (object) =>
        object.linkPull(NOW, {
          number: issue.number,
          repository,
          pullNumber: 1,
          requestId: uuid(),
        }),
      ),
    ).rejects.toThrow(/failed: repository/);

  for (const pullNumber of [0, 2_147_483_648])
    await expect(
      call(projectObjectName("ACME"), (object) =>
        object.linkPull(NOW, {
          number: issue.number,
          repository: "owner/repo",
          pullNumber,
          requestId: uuid(),
        }),
      ),
    ).rejects.toThrow(/failed: pullNumber/);

  // 1..19 plus the 12 above are 19 distinct links; the twentieth is still allowed.
  for (let number = 1; number < 21; number++)
    await link("ACME", issue.number, "owner/repo", number, NOW + number);

  // The twenty-first distinct link is refused rather than letting the thread grow unbounded.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.linkPull(NOW, {
        number: issue.number,
        repository: "owner/other",
        pullNumber: 21,
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/An issue links at most 20 pull requests \(failed: pull\)/);

  // The thread shows every link, ordered by repository and number.
  const thread = await projectObject("ACME").getIssue({ number: issue.number, limit: 1 });

  expect(thread.pulls).toHaveLength(20);
  expect(thread.pulls[0]).toMatchObject({ repository: "owner/repo", number: 1 });

  // Unlinking a link that is not there is a no-op; unlinking a real one removes it.
  await expect(
    projectObject("ACME").unlinkPull(NOW, {
      number: issue.number,
      repository: "owner/missing",
      pullNumber: 1,
      requestId: uuid(),
    }),
  ).resolves.toMatchObject({ removed: false });

  const removed = await projectObject("ACME").unlinkPull(NOW + 100, {
    number: issue.number,
    repository: "owner/repo",
    pullNumber: 12,
    requestId: uuid(),
  });

  expect(removed.removed).toBe(true);
  expect(removed.pulls).toHaveLength(19);
  expect(removed.pulls.some((pull) => pull.number === 12)).toBe(false);

  // A missing issue is refused by every link call.
  await expect(
    call(projectObjectName("ACME"), (object) =>
      object.linkPull(NOW, {
        number: 99,
        repository: "owner/repo",
        pullNumber: 1,
        requestId: uuid(),
      }),
    ),
  ).rejects.toThrow(/Issue `ACME-99` was not found/);
});

it("answers the epic and pull routes, and announces each write on the tracker feed", async () => {
  // Off, the epic routes are the unmatched-path 404 like every other tracker route.
  expect((await request("GET", "/api/projects/ACME/epics")).status).toBe(404);

  await trackerOn();

  const created = await api("POST", "", { code: "ACME", title: "Acme work", requestId: uuid() });

  expect(created.status).toBe(201);

  const feed = await SELF.fetch("https://worker/api/projects/events", {
    headers: { ...headers, Upgrade: "websocket" },
  });

  expect(feed.status).toBe(101);

  const socket = feed.webSocket!;
  const events: { type: string; codes?: string[] }[] = [];

  socket.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
  socket.accept();

  try {
    const epic = await api("POST", "/ACME/epics", {
      title: "The export epic",
      description: "Everything about exports",
      requestId: uuid(),
    });

    expect(epic.status).toBe(201);
    expect(epic.body.epic).toMatchObject({
      number: 1,
      code: "ACME",
      key: "ACME-1",
      status: "needs you",
      counts: { issues: 0, done: 0 },
    });

    await expect.poll(() => events.length, { timeout: 3000 }).toBe(1);
    expect(events[0]).toMatchObject({ type: "projects", codes: ["ACME"] });

    const listed = await api("GET", "/ACME/epics");

    expect(listed).toEqual({
      status: 200,
      body: {
        code: "ACME",
        epics: [epic.body.epic],
        nextCursor: null,
      },
    });

    const patched = await api("PATCH", `/ACME/epics/${epic.body.epic!.number}`, {
      title: "The export work",
      comment: "Renamed",
      requestId: uuid(),
    });

    expect(patched.status).toBe(200);
    expect(patched.body.epic).toMatchObject({ title: "The export work" });
    expect(patched.body.comment).toMatchObject({ body: "Renamed", itemKind: "epic" });

    const commented = await api("POST", `/ACME/epics/${epic.body.epic!.number}/comments`, {
      text: "A comment",
      requestId: uuid(),
    });

    expect(commented.status).toBe(201);

    const thread = await api("GET", `/ACME/epics/${epic.body.epic!.number}`);

    expect(thread.status).toBe(200);
    expect(thread.body).toMatchObject({
      code: "ACME",
      epic: { number: 1 },
      nextCommentId: null,
    });
    expect(thread.body.comments?.map((comment) => comment.body)).toEqual(["Renamed", "A comment"]);

    const issue = await api("POST", "/ACME/issues", {
      title: "An issue on it",
      epic: 1,
      requestId: uuid(),
    });

    expect(issue.status).toBe(201);
    expect(issue.body.issue).toMatchObject({ number: 2, epicNumber: 1 });

    // Every write above announced: the epic create, its patch and its comment, then this issue.
    await expect.poll(() => events.length, { timeout: 3000 }).toBe(4);

    const linked = await api("POST", `/ACME/issues/2/pulls`, {
      repository: "owner/repo",
      number: 7,
      requestId: uuid(),
    });

    expect(linked.status).toBe(201);
    expect(linked.body.pulls).toEqual([
      {
        repository: "owner/repo",
        number: 7,
        url: null,
        state: null,
        title: null,
        checkedAt: null,
      },
    ]);

    const unlinked = await api("POST", `/ACME/issues/2/pulls/unlink`, {
      repository: "owner/repo",
      number: 7,
      requestId: uuid(),
    });

    expect(unlinked.status).toBe(200);
    expect(unlinked.body).toMatchObject({ removed: true, pulls: [] });

    // An issue may be moved between epics through the API too.
    const moved = await api("PATCH", "/ACME/issues/2", {
      epic: null,
      requestId: uuid(),
    });

    expect(moved.status).toBe(200);
    expect(moved.body.issue).toMatchObject({ epicNumber: null });

    // Every write above announced; the project create's event predates the socket opening.
    await expect.poll(() => events.length, { timeout: 3000 }).toBe(7);
  } finally {
    socket.close();
  }
});

it("reads rows an earlier build left: no counts, a stored epic, a plain link and an answer without an epic", async () => {
  await trackerOn();

  // A directory row and a project object's data written before this step: no counts columns, an
  // epic with an issue on it, and a pull link holding only its identity.
  await directory().createProject(NOW, { code: "ACME", title: "Acme", requestId: uuid() });

  await inObject("projects", (sql) => {
    sql.exec(
      "UPDATE project SET counts_needs_you = NULL, counts_in_review = NULL, counts_done = NULL, counts_at = NULL WHERE code = 'ACME'",
    );
  });

  await projectObject("ACME").describe();

  await inObject(projectObjectName("ACME"), (sql) => {
    sql.exec(
      `INSERT INTO epic (number, title, author, created_at, updated_at)
       VALUES (1, 'An older epic', 'owner', ?, ?)`,
      NOW,
      NOW,
    );
    sql.exec(
      `INSERT INTO issue (number, epic_number, title, status, author, created_at, updated_at)
       VALUES (2, 1, 'An older issue', 'in review', 'owner', ?, ?)`,
      NOW,
      NOW,
    );
    sql.exec("INSERT INTO seq (name, value) VALUES ('item', 2)");
    sql.exec(
      `INSERT INTO issue_pull (issue_number, repository, number, url, state, title, checked_at)
       VALUES (2, 'owner/repo', 9, NULL, NULL, NULL, NULL)`,
    );
    sql.exec(
      "INSERT INTO request (request_key, kind, result, at) VALUES (?, 'create-issue', ?, ?)",
      "5a3a3a3a-0000-4000-8000-000000000000",
      JSON.stringify({
        issue: {
          number: 3,
          code: "ACME",
          key: "ACME-3",
          title: "Recorded without an epic",
          description: null,
          status: "in review",
          statusBy: null,
          author: "owner",
          authorTitle: null,
          createdAt: NOW,
          updatedAt: NOW,
          doneAt: null,
        },
      }),
      NOW,
    );
  });

  // The directory row has no counts; the list route asks the project object's own `describe` and
  // answers with them, then the next list reads the counts it recorded.
  expect(await api("GET", "")).toEqual({
    status: 200,
    body: {
      projects: [
        {
          code: "ACME",
          title: "Acme",
          description: null,
          ownerSession: null,
          isGeneral: false,
          archived: false,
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

  expect(
    await inObject(
      "projects",
      (sql) =>
        sql
          .exec<{ counts_needs_you: number; counts_in_review: number; counts_done: number }>(
            "SELECT counts_needs_you, counts_in_review, counts_done FROM project WHERE code = 'ACME'",
          )
          .toArray()[0],
    ),
  ).toEqual({ counts_needs_you: 0, counts_in_review: 1, counts_done: 0 });

  // The epic reads with its derived status and counts, and the issue with its epic and link.
  await expect(projectObject("ACME").getEpic({ number: 1 })).resolves.toMatchObject({
    epic: { number: 1, status: "in review", counts: { issues: 1, done: 0 } },
  });

  await expect(projectObject("ACME").getIssue({ number: 2 })).resolves.toMatchObject({
    issue: { number: 2, epicNumber: 1 },
    pulls: [
      { repository: "owner/repo", number: 9, url: null, state: null, title: null, checkedAt: null },
    ],
  });

  // A stored answer recorded before issues had an epic replays with `epicNumber: null`, not a
  // refusal: an older answer is read permissively.
  await expect(
    projectObject("ACME").createIssue(LATER, {
      title: "Replayed",
      author: "owner",
      requestId: "5a3a3a3a-0000-4000-8000-000000000000",
    }),
  ).resolves.toMatchObject({ issue: { number: 3, epicNumber: null } });
});

it("keeps the project list's counts exact after each issue write", async () => {
  await trackerOn();
  await newProject("ACME");

  const counts = async () => (await api("GET", "")).body.projects?.[0]?.counts;

  expect(await counts()).toEqual({ needsYou: 0, inReview: 0, done: 0 });

  const issue = await newIssue("ACME", "First");

  expect(await counts()).toEqual({ needsYou: 0, inReview: 1, done: 0 });

  await projectObject("ACME").updateIssue(LATER, {
    number: issue.number,
    status: "done",
    by: "owner",
    requestId: uuid(),
  });

  expect(await counts()).toEqual({ needsYou: 0, inReview: 0, done: 1 });

  await newIssue("ACME", "Second", LATER + 1, {
    status: "needs you",
    comment: "Who signs this off?",
  });

  expect(await counts()).toEqual({ needsYou: 1, inReview: 0, done: 1 });

  // A project object from before the cache never reports; a list repairs it from `describe`.
  await inObject("projects", (sql) => {
    sql.exec(
      "UPDATE project SET counts_needs_you = NULL, counts_in_review = NULL, counts_done = NULL, counts_at = NULL",
    );
  });

  await expect.poll(counts, { timeout: 3000 }).toEqual({
    needsYou: 1,
    inReview: 0,
    done: 1,
  });
});
