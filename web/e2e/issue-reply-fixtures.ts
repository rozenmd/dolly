import * as Schema from "effect/Schema";

/**
 * The fixtures the reply-notification screenshots and the browser spec share, staged through the
 * test Worker's real HTTP write API: one project assigned to a session, one with no session, one
 * whose assigned session does not exist, the general project, and an epic. The two delivery states
 * the real server can reach in a test (`unassigned`, `missing`) are awaited on the real alarm.
 *
 * Fixed codes and titles are deliberate: the "before" screenshots (the branch without the web
 * change) and the after ones must show the same issue, comment and page state.
 */

export const REPLY_CODES = { owned: "OWNSES", none: "NOSESS", gone: "GONESS" } as const;

/** A well-formed session public id no session has, so the alarm settles the reply `missing`. */
export const ABSENT_SESSION = "zzzzzzzzzzzz";

const ProjectsAnswer = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      code: Schema.String,
      title: Schema.String,
      ownerSession: Schema.optional(Schema.NullOr(Schema.String)),
      isGeneral: Schema.optional(Schema.Boolean),
      archived: Schema.Boolean,
    }),
  ),
});

const CreatedProject = Schema.Struct({ project: Schema.Struct({ code: Schema.String }) });

const CreatedIssue = Schema.Struct({ issue: Schema.Struct({ number: Schema.Finite }) });

const CreatedEpic = Schema.Struct({ epic: Schema.Struct({ number: Schema.Finite }) });

const CreatedComment = Schema.Struct({
  code: Schema.String,
  comment: Schema.Struct({ id: Schema.Finite }),
});

const ThreadAnswer = Schema.Struct({
  comments: Schema.Array(
    Schema.Struct({ id: Schema.Finite, delivery: Schema.optional(Schema.String) }),
  ),
});

type WriteBody = Readonly<Record<string, string | number | boolean>>;

/** One staged reply's project code, issue number and comment id, for a spec to open and retry. */
export type StagedReply = { code: string; number: number; comment: number };

export type ReplyFixtures = {
  readonly base: string;
  /** The seeded session's public id: the owner of `OWNSES`. */
  readonly session: string;
  readonly owned: { code: string; number: number };
  readonly none: StagedReply;
  readonly gone: StagedReply;
  /** The comment `GONESS`'s issue was created with: it has no outbox row, so Retry is a real 404. */
  readonly goneOpening: { code: string; number: number; comment: number };
  readonly general: { code: string; number: number };
  readonly epic: { code: string; key: string };
};

const decode = <A>(schema: Schema.ConstraintDecoder<A>, body: string): A =>
  Schema.decodeUnknownSync(Schema.fromJsonString(schema))(body);

const uuid = () => crypto.randomUUID();

/** A tracker API request against the test Worker: base is its URL, path starts at `/api`. */
export function apiRequest(base: string) {
  return async (path: string, init: RequestInit = {}) => {
    const response = await fetch(new URL(`/api${path}`, base), init);

    if (!response.ok)
      throw new Error(
        `${init.method ?? "GET"} ${path} answered ${response.status}: ${await response.text()}`,
      );

    return response.text();
  };
}

/** Stage every fixture over HTTP, then wait for the two real delivery states the alarm reaches. */
export async function stageReplyFixtures(base: string): Promise<ReplyFixtures> {
  const request = apiRequest(base);

  const write = (method: "POST" | "PUT" | "PATCH", path: string, body: WriteBody) =>
    request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const createProject = async (code: string, title: string, ownerSession?: string) => {
    const fields = { code, title, requestId: uuid() };

    const body = ownerSession === undefined ? fields : { ...fields, ownerSession };

    return decode(CreatedProject, await write("POST", "/projects", body)).project;
  };

  const createIssue = async (code: string, title: string, comment?: string) => {
    const fields = {
      title,
      status: comment === undefined ? "in review" : "needs you",
      requestId: uuid(),
    };

    const body = comment === undefined ? fields : { ...fields, comment };

    return decode(CreatedIssue, await write("POST", `/projects/${code}/issues`, body)).issue;
  };

  const addComment = async (code: string, number: number, text: string) =>
    decode(
      CreatedComment,
      await write("POST", `/projects/${code}/issues/${number}/comments`, {
        text,
        requestId: uuid(),
      }),
    ).comment;

  const thread = async (code: string, number: number) =>
    decode(ThreadAnswer, await request(`/projects/${code}/issues/${number}`));

  /** The alarm settles the outbox row within a beat; wait for its real terminal reason. */
  const awaitDelivery = async (code: string, number: number, comment: number) => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const found = (await thread(code, number)).comments.find((entry) => entry.id === comment);

      if (found?.delivery !== undefined) return found.delivery;

      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    throw new Error(`${code}-${number}#${comment} never reported a delivery`);
  };

  await write("PUT", "/settings/projects", { enabled: true });

  // Turning the tracker on makes the general project readable; a list that says on must list it.
  const projects = decode(ProjectsAnswer, await request("/projects")).projects;

  if (!projects.some((project) => project.code === "GEN" && project.isGeneral === true))
    throw new Error("The general project is missing from the tracker's list");

  const sessions = decode(
    Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
    await request("/sessions"),
  );

  const seeded = sessions.find((session) => session.title === "Seeded dev session");

  if (seeded === undefined) throw new Error("The seeded dev session is missing");

  await createProject(REPLY_CODES.owned, "Owned by a session", seeded.id);
  await createProject(REPLY_CODES.none, "No session");
  await createProject(REPLY_CODES.gone, "Session gone", ABSENT_SESSION);

  const ownedIssue = await createIssue(REPLY_CODES.owned, "Report the build result");

  const noneIssue = await createIssue(REPLY_CODES.none, "Reply about the export");

  const noneComment = await addComment(
    REPLY_CODES.none,
    noneIssue.number,
    "Here is the export detail.",
  );

  const noneDelivery = await awaitDelivery(REPLY_CODES.none, noneIssue.number, noneComment.id);

  if (noneDelivery !== "unassigned")
    throw new Error(`NOSESS delivered as ${noneDelivery}, expected unassigned`);

  const goneIssue = await createIssue(
    REPLY_CODES.gone,
    "Reply about the redirect",
    "Please pick this up.",
  );

  const goneThread = await thread(REPLY_CODES.gone, goneIssue.number);

  const goneOpening = goneThread.comments[0];

  if (goneOpening === undefined) throw new Error("The GONESS issue has no opening comment");

  const goneComment = await addComment(
    REPLY_CODES.gone,
    goneIssue.number,
    "Here is the redirect detail.",
  );

  const goneDelivery = await awaitDelivery(REPLY_CODES.gone, goneIssue.number, goneComment.id);

  if (goneDelivery !== "missing")
    throw new Error(`GONESS delivered as ${goneDelivery}, expected missing`);

  const generalIssue = await createIssue("GEN", "Ask the chief");

  const epic = decode(
    CreatedEpic,
    await write("POST", `/projects/${REPLY_CODES.none}/epics`, {
      title: "Reply on an epic",
      requestId: uuid(),
    }),
  ).epic;

  return {
    base,
    session: seeded.id,
    owned: { code: REPLY_CODES.owned, number: ownedIssue.number },
    none: { code: REPLY_CODES.none, number: noneIssue.number, comment: noneComment.id },
    gone: { code: REPLY_CODES.gone, number: goneIssue.number, comment: goneComment.id },
    goneOpening: {
      code: REPLY_CODES.gone,
      number: goneIssue.number,
      comment: goneOpening.id,
    },
    general: { code: "GEN", number: generalIssue.number },
    epic: { code: REPLY_CODES.none, key: `${REPLY_CODES.none}-E${epic.number}` },
  };
}
