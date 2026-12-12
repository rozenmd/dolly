import { createCommentVector } from "../../../test/create-comment-fixture";
import { describe, expect, it, vi } from "vite-plus/test";
import { RequestError } from "./api";
import {
  ISSUE_STATUSES,
  STATUS_QUERIES,
  STATUS_TITLES,
  countsFor,
  applyComment,
  applyStatus,
  epicPage,
  issuePage,
  issueThread,
  isGeneralProject,
  mergeIssues,
  needsYouTotal,
  BODY_MAX,
  PROJECT_DESCRIPTION_MAX,
  liveCodesMatch,
  overLimit,
  ownerChoices,
  parseEpicKey,
  parseIssueKey,
  parsePullReference,
  projectChoices,
  createIssue,
  rearmIssueReply,
  replyDeliveryLine,
  replyRetryOutcome,
  replyRetryRequest,
  replySentence,
  setProjectOwner,
  projectList,
  projectNeedsYou,
  sectionFromPages,
  stableRequest,
  type Issue,
  type IssueComment,
  withPendingEpic,
  withPendingStatus,
  type IssuePage,
  type Project,
} from "./issues";

const project = (code: string, title: string, archived = false): Project => ({
  code,
  title,
  description: null,
  ownerSession: null,
  archived,
  createdAt: 1_700_000_000_000,
});

const issue = (fields: Partial<Issue> & { code: string; number: number }): Issue => ({
  key: `${fields.code}-${fields.number}`,
  epicNumber: null,
  title: `Issue ${fields.number}`,
  description: null,
  status: "needs you",
  statusBy: null,
  author: "owner",
  authorTitle: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  doneAt: null,
  ...fields,
});

const page = (fields: Partial<IssuePage> & { code: string }): IssuePage => ({
  issues: [],
  nextCursor: null,
  ...fields,
});

const counts = (needsYou: number, inReview: number, done: number) => ({
  needsYou,
  inReview,
  done,
  epics: 0,
});

describe("issue tracker wire mapping", () => {
  it("reads the projects list the API answers, archived flag included", () => {
    const projects = projectList(
      JSON.stringify({
        projects: [
          {
            code: "ACME",
            title: "Acme",
            description: "The main one",
            archived: false,
            createdAt: 10,
          },
          {
            code: "BOLT",
            title: "Bolt",
            description: null,
            archived: true,
            createdAt: 20,
          },
        ],
      }),
    );

    expect(projects.map((value) => [value.code, value.archived])).toEqual([
      ["ACME", false],
      ["BOLT", true],
    ]);
  });

  it("maps a page of issues with its counts and next cursor exactly as the API spells them", () => {
    const decoded = issuePage(
      JSON.stringify({
        code: "ACME",
        issues: [
          {
            number: 128,
            code: "ACME",
            key: "ACME-128",
            epicNumber: null,
            title: "Fix the login redirect",
            description: null,
            status: "needs you",
            statusBy: "owner",
            author: "owner",
            authorTitle: null,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_050_000,
            doneAt: null,
          },
        ],
        counts: { needsYou: 3, inReview: 1, done: 2, epics: 0 },
        nextCursor: "cursor-1",
      }),
    );

    expect(decoded.issues[0]).toMatchObject({
      key: "ACME-128",
      status: "needs you",
      updatedAt: 1_700_000_050_000,
    });
    expect(decoded.counts).toEqual({ needsYou: 3, inReview: 1, done: 2, epics: 0 });
    expect(decoded.nextCursor).toBe("cursor-1");
  });

  it("uses the stored status spellings and their query spellings", () => {
    expect(ISSUE_STATUSES).toEqual(["needs you", "in review", "done"]);
    expect(STATUS_QUERIES).toEqual({
      "needs you": "needs-you",
      "in review": "in-review",
      done: "done",
    });
    expect(STATUS_TITLES).toEqual({
      "needs you": "Needs you",
      "in review": "In review",
      done: "Done",
    });
  });
});

describe("issue list sections", () => {
  it("merges projects by last activity and sums the whole-project counts", () => {
    const section = sectionFromPages("needs you", [
      page({
        code: "ACME",
        issues: [
          issue({ code: "ACME", number: 1, updatedAt: 300 }),
          issue({ code: "ACME", number: 2, updatedAt: 100 }),
        ],
        counts: counts(4, 2, 1),
        nextCursor: "acme-next",
      }),
      page({
        code: "BOLT",
        issues: [issue({ code: "BOLT", number: 1, updatedAt: 200 })],
        counts: counts(2, 0, 3),
      }),
    ]);

    expect(section.issues.map((row) => row.key)).toEqual(["ACME-1", "BOLT-1", "ACME-2"]);
    expect(section.count).toBe(6);
    expect(section.cursors).toEqual({ ACME: "acme-next" });
  });

  it("orders equal activity by issue number, newest first", () => {
    expect(
      mergeIssues([
        [
          issue({ code: "ACME", number: 2, updatedAt: 5 }),
          issue({ code: "ACME", number: 9, updatedAt: 5 }),
        ],
      ]).map((row) => row.key),
    ).toEqual(["ACME-9", "ACME-2"]);
  });

  it("counts a status from the counts, falling back to the rows an older object answered", () => {
    const withCounts = page({ code: "ACME", counts: counts(7, 3, 2), issues: [] });

    const withoutCounts = page({
      code: "BOLT",
      issues: [issue({ code: "BOLT", number: 1 }), issue({ code: "BOLT", number: 2 })],
    });

    expect(countsFor([withCounts, withoutCounts], "needs you")).toBe(9);
    expect(countsFor([withCounts, withoutCounts], "in review")).toBe(3);
    expect(countsFor([withCounts, withoutCounts], "done")).toBe(2);
  });

  it("counts the sidebar badge from one-row pages by their counts", () => {
    expect(
      needsYouTotal([
        page({
          code: "ACME",
          issues: [issue({ code: "ACME", number: 1 })],
          counts: counts(3, 0, 0),
        }),
        page({ code: "BOLT", counts: counts(0, 0, 0) }),
      ]),
    ).toBe(3);

    // An older object answers no counts: its one-row page still names one issue.
    expect(
      needsYouTotal([page({ code: "ACME", issues: [issue({ code: "ACME", number: 1 })] })]),
    ).toBe(1);
  });

  it("lists every project after All projects, spelled CODE · Name", () => {
    expect(projectChoices([project("ACME", "Acme"), project("BOLT", "Bolt")])).toEqual([
      { value: "", label: "All projects" },
      { value: "ACME", label: "ACME · Acme" },
      { value: "BOLT", label: "BOLT · Bolt" },
    ]);
  });
});

describe("issue detail", () => {
  it("names a project and number from CODE-123, and nothing from a looser spelling", () => {
    expect(parseIssueKey("ACME-12")).toEqual({ code: "ACME", number: 12 });
    expect(parseIssueKey("ABC-1")).toEqual({ code: "ABC", number: 1 });
    expect(parseIssueKey("ABCDEF-999")).toEqual({ code: "ABCDEF", number: 999 });
    expect(parseIssueKey("acme-12")).toBeNull();
    expect(parseIssueKey("ACME-0")).toBeNull();
    expect(parseIssueKey("ACME-012")).toBeNull();
    expect(parseIssueKey("TOOLONG-1")).toBeNull();
    expect(parseIssueKey("ACME")).toBeNull();
    expect(parseIssueKey("ACME-1/comments")).toBeNull();
  });

  it("reads a thread with its comments and linked pull requests", () => {
    const thread = issueThread(
      JSON.stringify({
        code: "ACME",
        issue: issue({ code: "ACME", number: 7, title: "Fix the redirect" }),
        comments: [
          {
            id: 1,
            itemKind: "issue",
            itemNumber: 7,
            body: "First look.",
            author: "owner",
            authorTitle: null,
            createdAt: 1_700_000_000_000,
          },
          {
            id: 2,
            itemKind: "issue",
            itemNumber: 7,
            body: "Still failing.",
            author: "owner",
            authorTitle: null,
            createdAt: 1_700_000_100_000,
          },
        ],
        pulls: [
          {
            repository: "acme/web",
            number: 41,
            url: null,
            state: null,
            title: null,
            checkedAt: null,
          },
        ],
        nextCommentId: null,
      }),
    );

    expect(thread.issue.key).toBe("ACME-7");
    expect(thread.comments.map((comment) => comment.body)).toEqual([
      "First look.",
      "Still failing.",
    ]);
    expect(thread.pulls[0]).toMatchObject({ repository: "acme/web", number: 41 });
    expect(thread.nextCommentId).toBeNull();
  });
});

describe("project counts", () => {
  it("sums the project answers when every count is known", () => {
    const listed = [
      { ...project("ACME", "Acme"), counts: { needsYou: 2, inReview: 1, done: 3 } },
      { ...project("BOLT", "Bolt"), counts: { needsYou: 1, inReview: 0, done: 0 } },
    ];

    expect(projectNeedsYou(listed)).toBe(3);
  });

  it("answers null when any project's count is unknown, so the badge falls back", () => {
    const listed = [
      { ...project("ACME", "Acme"), counts: { needsYou: 2, inReview: 1, done: 3 } },
      project("BOLT", "Bolt"),
    ];

    expect(projectNeedsYou(listed)).toBeNull();
  });

  it("reads an optional counts object from the projects answer", () => {
    const listed = projectList(
      JSON.stringify({
        projects: [
          {
            code: "ACME",
            title: "Acme",
            description: null,
            archived: false,
            createdAt: 1,
            counts: { needsYou: 4, inReview: 2, done: 9 },
          },
          {
            code: "BOLT",
            title: "Bolt",
            description: null,
            archived: false,
            createdAt: 1,
          },
        ],
      }),
    );

    expect(projectNeedsYou(listed)).toBeNull();
    expect(listed[0]?.counts).toEqual({ needsYou: 4, inReview: 2, done: 9 });
  });
});

const comment = (id: number, body: string): IssueComment => ({
  id,
  itemKind: "issue",
  itemNumber: 1,
  body,
  author: "owner",
  authorTitle: null,
  createdAt: 1_700_000_000_000 + id,
});

const threadWith = (comments: IssueComment[]) =>
  issueThread(
    JSON.stringify({
      code: "ACME",
      issue: issue({ code: "ACME", number: 1, title: "Fix the redirect" }),
      comments,
      pulls: [],
      nextCommentId: null,
    }),
  );

describe("detail writes", () => {
  it("reuses one request id while the payload is unchanged and mints on a change", () => {
    const first = stableRequest(undefined, "ACME-1\u0000Checked.", () => "id-one");
    const retry = stableRequest(first, "ACME-1\u0000Checked.", () => "id-two");
    const edited = stableRequest(retry, "ACME-1\u0000Checked again.", () => "id-three");

    expect(first.id).toBe("id-one");
    expect(retry.id).toBe("id-one");
    expect(edited.id).toBe("id-three");
  });

  it("keeps a comment that landed during a move and a move that landed after a comment", () => {
    const base = threadWith([comment(1, "First."), comment(2, "Second.")]);

    const moved = {
      code: "ACME",
      issue: { ...base.issue, status: "in review" as const },
      comment: comment(3, "Back to review."),
    };

    const later = comment(4, "Landed during the move.");

    const commentThenMove = applyComment(base, later);
    const moveAfterComment = applyStatus(commentThenMove, moved);

    expect(moveAfterComment.issue.status).toBe("in review");
    expect(moveAfterComment.comments.map((entry) => entry.id)).toEqual([1, 2, 3, 4]);

    const moveThenComment = applyComment(applyStatus(base, moved), later);

    expect(moveThenComment.issue.status).toBe("in review");
    expect(moveThenComment.comments.map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
  });

  it("does not append the same comment twice", () => {
    const base = threadWith([comment(1, "First.")]);

    expect(applyComment(base, comment(1, "First.")).comments).toHaveLength(1);
  });
});

describe("epics", () => {
  it("reads an epic page with its derived status and done count", () => {
    const epics = epicPage(
      JSON.stringify({
        code: "ACME",
        epics: [
          {
            number: 4,
            code: "ACME",
            key: "ACME-4",
            title: "Ship the export",
            description: "One export a week.",
            author: "owner",
            authorTitle: null,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_100_000,
            status: "needs you",
            counts: { issues: 5, done: 2 },
          },
        ],
        nextCursor: null,
      }),
    );

    expect(epics).toHaveLength(1);
    expect(epics[0]).toMatchObject({ key: "ACME-4", status: "needs you" });
    expect(epics[0]?.counts).toEqual({ issues: 5, done: 2 });
  });

  it("rejects a page without the counts an epic needs", () => {
    expect(() =>
      epicPage(
        JSON.stringify({
          code: "ACME",
          epics: [{ number: 4, code: "ACME", key: "ACME-4", title: "No counts" }],
          nextCursor: null,
        }),
      ),
    ).toThrow();
  });
});

it("keeps a move's optimistic status over a live reread", () => {
  const base = threadWith([comment(1, "First.")]);
  const reread = { ...base, issue: { ...base.issue, status: "needs you" as const } };

  expect(withPendingStatus(reread, "done").issue.status).toBe("done");
  expect(withPendingStatus(reread, undefined).issue.status).toBe("needs you");
});

it("parses epic addresses and pull references, and keeps a session link optional", () => {
  expect(parseEpicKey("ACME-E12")).toEqual({ code: "ACME", number: 12 });
  expect(parseEpicKey("ACME-12")).toBeNull();
  expect(parseEpicKey("acme-e12")).toBeNull();

  expect(parsePullReference("acme/web#41")).toEqual({ repository: "acme/web", number: 41 });
  expect(parsePullReference("ACME/Web#7")).toEqual({ repository: "acme/web", number: 7 });
  expect(parsePullReference("https://github.com/acme/web/pull/41")).toEqual({
    repository: "acme/web",
    number: 41,
  });
  expect(parsePullReference("acme/web/pull/41")).toEqual({ repository: "acme/web", number: 41 });
  expect(parsePullReference("acme/web#0")).toBeNull();
  expect(parsePullReference("acme#41")).toBeNull();
  expect(parsePullReference("not a pull request")).toBeNull();

  const answer = {
    code: "ACME",
    comments: [],
    pulls: [],
    nextCommentId: null,
  };

  const issue = {
    number: 1,
    code: "ACME",
    key: "ACME-1",
    epicNumber: null,
    title: "Fix the redirect",
    description: null,
    status: "needs you",
    statusBy: null,
    author: "owner",
    authorTitle: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    doneAt: null,
  };

  expect(issueThread(JSON.stringify({ ...answer, issue })).issue.sessionId).toBeUndefined();
  expect(
    issueThread(JSON.stringify({ ...answer, issue: { ...issue, sessionId: "session-7" } })).issue
      .sessionId,
  ).toBe("session-7");
  expect(
    issueThread(JSON.stringify({ ...answer, issue: { ...issue, sessionId: null } })).issue
      .sessionId,
  ).toBeNull();
});

it("keeps an epic choice over a live reread until its write answers", () => {
  const base = threadWith([comment(1, "First.")]);

  expect(withPendingEpic(base, 4).issue.epicNumber).toBe(4);
  expect(withPendingEpic(base, null).issue.epicNumber).toBeNull();
  expect(withPendingEpic(base, undefined)).toBe(base);
});

it("refuses text past the server caps", () => {
  expect(overLimit("x".repeat(BODY_MAX), BODY_MAX)).toBe(false);
  expect(overLimit("x".repeat(BODY_MAX + 1), BODY_MAX)).toBe(true);
  expect(overLimit("x".repeat(PROJECT_DESCRIPTION_MAX), PROJECT_DESCRIPTION_MAX)).toBe(false);
  expect(overLimit("x".repeat(PROJECT_DESCRIPTION_MAX + 1), PROJECT_DESCRIPTION_MAX)).toBe(true);
});

it("matches a live frame by the URL code or the loaded canonical code", () => {
  expect(liveCodesMatch(undefined, "ACME")).toBe(true);
  expect(liveCodesMatch(["ACME"], "")).toBe(true);
  expect(liveCodesMatch(["BOLT"], "ACME")).toBe(false);
  // Without an alias in the list answer, an old URL code cannot match a renamed frame.
  expect(liveCodesMatch(["NEW"], "OLD", undefined)).toBe(false);
  expect(liveCodesMatch(["ACME"], "OLD", "ACME")).toBe(true);
  expect(liveCodesMatch(["GEN"], "ACME", undefined)).toBe(false);
});

describe("ownerChoices", () => {
  it("starts with No owner, then the orchestrators by title", () => {
    expect(
      ownerChoices([
        { id: "zzzzzzzzzzzz", title: "Zeta" },
        { id: "aaaaaaaaaaaa", title: "Alpha" },
      ]),
    ).toEqual([
      { value: "", label: "No owner" },
      { value: "aaaaaaaaaaaa", label: "Alpha" },
      { value: "zzzzzzzzzzzz", label: "Zeta" },
    ]);
  });

  it("keeps an owner the orchestrator list does not hold, as Session <id>", () => {
    expect(ownerChoices([{ id: "aaaaaaaaaaaa", title: "Alpha" }], "bbbbbbbbbbbb")).toEqual([
      { value: "", label: "No owner" },
      { value: "aaaaaaaaaaaa", label: "Alpha" },
      { value: "bbbbbbbbbbbb", label: "Session bbbbbbbbbbbb" },
    ]);
  });

  it("does not repeat an owner the list already holds, and lists none when there is none", () => {
    expect(ownerChoices([{ id: "aaaaaaaaaaaa", title: "Alpha" }], "aaaaaaaaaaaa")).toEqual([
      { value: "", label: "No owner" },
      { value: "aaaaaaaaaaaa", label: "Alpha" },
    ]);
    expect(ownerChoices([])).toEqual([{ value: "", label: "No owner" }]);
  });

  it("accepts a project answer without the owner field, as an older Worker sends", () => {
    const answered = JSON.stringify({
      projects: [{ code: "ACME", title: "Acme", description: null, archived: false, createdAt: 1 }],
    });

    expect(projectList(answered)[0]?.ownerSession).toBeUndefined();
  });
});

describe("setProjectOwner", () => {
  const answer = (ownerSession: string | null) =>
    new Response(
      JSON.stringify({
        project: {
          code: "ACME",
          title: "Acme",
          description: null,
          ownerSession,
          archived: false,
          createdAt: 1_700_000_000_000,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  it("PUTs the session to the project's owner route and reads the project back", async () => {
    const sent: { url: string; init: RequestInit | undefined }[] = [];

    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, init });

      return answer("abcdefghijkl");
    });

    try {
      const updated = await setProjectOwner("ACME", "abcdefghijkl", "request-1");

      expect(updated.ownerSession).toBe("abcdefghijkl");
      expect(sent[0]?.url).toBe("/api/projects/ACME/owner");
      expect(sent[0]?.init?.method).toBe("PUT");
      expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({
        session: "abcdefghijkl",
        requestId: "request-1",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends null to clear the owner, and shows the server's refusal text", async () => {
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).session).toBe(null);

      return new Response(
        JSON.stringify({ error: "Session `abcdefghijkl` already owns project `BETA`" }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    });

    try {
      await expect(setProjectOwner("ACME", null)).rejects.toThrow(
        "Session `abcdefghijkl` already owns project `BETA`",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("createIssue", () => {
  const record = {
    number: 1,
    code: "ACME",
    key: "ACME-1",
    epicNumber: null,
    title: "Needs the owner",
    description: null,
    status: "needs you",
    statusBy: null,
    author: "owner",
    authorTitle: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    doneAt: null,
  };

  it("sends the first comment in the create body", async () => {
    const sent: { url: string; init: RequestInit | undefined }[] = [];

    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, init });

      return new Response(
        JSON.stringify({
          issue: record,
          comment: {
            id: 1,
            itemKind: "issue",
            itemNumber: 1,
            body: "Say why",
            author: "owner",
            authorTitle: null,
            createdAt: record.createdAt,
          },
        }),
        {
          status: 201,
          headers: { "content-type": "application/json" },
        },
      );
    });

    try {
      const created = await createIssue(
        "ACME",
        { title: "Needs the owner", status: "needs you", comment: "Say why" },
        "request-1",
      );

      expect(created.key).toBe("ACME-1");
      expect(sent).toHaveLength(1);
      expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({
        title: "Needs the owner",
        status: "needs you",
        comment: "Say why",
        requestId: "request-1",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("posts the comment itself when an older Worker omits the comment field", async () => {
    const sent: { url: string; init: RequestInit | undefined }[] = [];

    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, init });

      return new Response(
        JSON.stringify(
          url.endsWith("/comments")
            ? {
                code: "ACME",
                comment: {
                  id: 1,
                  itemKind: "issue",
                  itemNumber: 1,
                  body: "Say why",
                  author: "owner",
                  authorTitle: null,
                  createdAt: 1_700_000_000_000,
                },
              }
            : { issue: record },
        ),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    });

    try {
      await createIssue(
        "ACME",
        { title: "Needs the owner", status: "needs you", comment: "Say why" },
        createCommentVector.requestId,
      );

      expect(sent.map((entry) => entry.url)).toEqual([
        "/api/projects/ACME/issues",
        "/api/projects/ACME/issues/1/comments",
      ]);
      expect(JSON.parse(String(sent[1]?.init?.body)).text).toBe("Say why");

      // A derived id, so a retried save posts the comment once.
      // SAFETY: the body is the JSON this test just had parsed, and its `requestId` is the string
      // the client sent.
      const derived = String(JSON.parse(String(sent[1]?.init?.body)).requestId);

      expect(derived).toBe(createCommentVector.commentId);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not post a follow-up when the create explicitly answers comment: null", async () => {
    const send = vi.fn(
      async () =>
        new Response(JSON.stringify({ issue: record, comment: null }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );

    vi.stubGlobal("fetch", send);

    try {
      await createIssue("ACME", { title: "A retry", comment: "Do not publish" });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses an invalid comment before sending a create to an older Worker", async () => {
    const send = vi.fn();

    vi.stubGlobal("fetch", send);

    try {
      await expect(
        createIssue("ACME", { title: "Invalid", comment: "a".repeat(20_001) }),
      ).rejects.toThrow("1 to 20,000");
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the text and says why when the follow-up comment is refused", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/comments")
        ? new Response(JSON.stringify({ error: "The tracker is off." }), {
            status: 404,
            headers: { "content-type": "application/json" },
          })
        : new Response(JSON.stringify({ issue: record }), {
            status: 201,
            headers: { "content-type": "application/json" },
          }),
    );

    try {
      await expect(
        createIssue("ACME", { title: "Needs the owner", comment: "Say why" }, "request-1"),
      ).rejects.toThrow(/tracker is off|Request failed/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("isGeneralProject", () => {
  it("uses the answer's own flag, so a renamed general project is still general", () => {
    expect(isGeneralProject({ code: "GEN" })).toBe(true);
    expect(isGeneralProject({ code: "GENMAIN", isGeneral: true })).toBe(true);
    expect(isGeneralProject({ code: "ACME", isGeneral: false })).toBe(false);
  });

  it("falls back to the code for an older Worker that answers no flag", () => {
    expect(isGeneralProject({ code: "ACME" })).toBe(false);
    // An older Worker cannot say a renamed GEN is general; the dialog then offers the control, and
    // the server (which refuses GEN an owner) is still the authority on the write.
    expect(isGeneralProject({ code: "GENMAIN" })).toBe(false);
  });
});

describe("reply sentence", () => {
  const replyProject = (
    ownerSession: string | null,
    isGeneral = false,
  ): Pick<Project, "code" | "ownerSession" | "isGeneral"> => ({
    code: "ACME",
    ownerSession,
    isGeneral,
  });

  it("names the project's assigned session", () => {
    expect(replySentence(replyProject("abcdefghijkl"))).toBe(
      "Your reply is sent to this project's session.",
    );
  });

  it("names the chief of staff for the general project, renamed or not", () => {
    expect(replySentence(replyProject(null, true))).toBe(
      "Your reply is sent to the chief of staff.",
    );
    expect(replySentence({ code: "GENMAIN", ownerSession: null, isGeneral: true })).toBe(
      "Your reply is sent to the chief of staff.",
    );
  });

  it("says nobody is notified when no session is assigned", () => {
    expect(replySentence(replyProject(null))).toBe(
      "No session is assigned, so nobody is notified of your reply.",
    );
  });

  it("says nothing about a project the loaded list does not hold", () => {
    expect(replySentence(undefined)).toBeNull();
  });
});

describe("reply delivery line", () => {
  it("says each reason the tracker reports", () => {
    expect(replyDeliveryLine("unassigned")).toBe(
      "Not delivered: no session is assigned to this project.",
    );
    expect(replyDeliveryLine("missing")).toBe(
      "Not delivered: the project's session no longer exists.",
    );
    expect(replyDeliveryLine("gave-up")).toBe("Not delivered: the session could not be reached.");
    expect(replyDeliveryLine("paused")).toBe(
      "Not delivered: the project is archived or the tracker is off.",
    );
  });

  it("still says not delivered for a value this client does not know", () => {
    expect(replyDeliveryLine("temporarily-unavailable")).toBe("Not delivered.");
  });

  it("says nothing without a delivery", () => {
    expect(replyDeliveryLine(undefined)).toBeNull();
  });

  it("keeps the delivery field, known or unknown, when reading the thread", () => {
    const base = threadWith([comment(1, "Delivered."), comment(2, "Unknown.")]);

    expect(base.comments[0]?.delivery).toBeUndefined();

    const answered = threadWith([
      { ...comment(1, "Gave up."), delivery: "gave-up" },
      { ...comment(2, "A newer reason."), delivery: "deferred" },
    ]);

    expect(answered.comments.map((entry) => entry.delivery)).toEqual(["gave-up", "deferred"]);
  });
});

describe("reply retry", () => {
  it("clears the line when the re-arm answers pending", async () => {
    expect(await replyRetryOutcome(async () => undefined)).toBe("pending");
  });

  it("rereads the issue when the server says it was not in a failed state", async () => {
    expect(
      await replyRetryOutcome(async () => {
        throw new RequestError("Only a reply whose delivery gave up can be retried", 409);
      }),
    ).toBe("refetch");
  });

  it("fails for a 404, a 5xx and a dropped connection", async () => {
    for (const cause of [
      new RequestError("Reply not found", 404),
      new RequestError("The issue tracker is unavailable right now", 503),
      new TypeError("Failed to fetch"),
    ]) {
      expect(
        await replyRetryOutcome(async () => {
          throw cause;
        }),
      ).toBe("failed");
    }
  });

  it("keeps one request id for the same click and mints one for a changed line", () => {
    let minted = 0;
    const mint = () => `id-${(minted += 1)}`;
    const failed = { id: 4, delivery: "gave-up" };

    const first = replyRetryRequest(undefined, "ACME", 7, failed, mint);
    const again = replyRetryRequest(first, "ACME", 7, failed, mint);
    const changed = replyRetryRequest(again, "ACME", 7, { ...failed, delivery: "missing" }, mint);

    expect(first.id).toBe("id-1");
    expect(again.id).toBe("id-1");
    expect(changed.id).toBe("id-2");
    expect(minted).toBe(2);
  });

  it("POSTs the re-arm route with the request id and reads its pending answer", async () => {
    const sent: { url: string; init?: RequestInit }[] = [];

    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, init });

      return new Response(JSON.stringify({ code: "ACME", commentId: 4, delivery: "pending" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      await rearmIssueReply("ACME", 7, 4, "request-one");

      expect(sent[0]?.url).toBe("/api/projects/ACME/issues/7/comments/4/rearm");
      expect(sent[0]?.init?.method).toBe("POST");
      expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({ requestId: "request-one" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("surfaces the server's 409 and refuses an answer that is not pending", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({ error: "Only a reply whose delivery gave up can be retried" }),
          {
            status: 409,
            headers: { "content-type": "application/json" },
          },
        ),
    );

    try {
      await expect(rearmIssueReply("ACME", 7, 4, "request-one")).rejects.toMatchObject({
        status: 409,
      });
    } finally {
      vi.unstubAllGlobals();
    }

    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ code: "ACME", commentId: 4, delivery: "delivered" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    try {
      await expect(rearmIssueReply("ACME", 7, 4, "request-one")).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
